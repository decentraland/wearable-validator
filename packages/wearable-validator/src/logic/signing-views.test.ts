import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WebIO } from "@gltf-transform/core";
import { KHRMaterialsSpecular } from "@gltf-transform/extensions";
import { manifest } from "../manifest/index.js";
import type { CaptureRequest, Renderer } from "../types.js";
import { digest } from "./captures.js";
import { clipSeconds, propWindows, randomMoments, type PropWindows, type Window } from "./clip-moments.js";
import { parseGlb } from "./gltf.js";
import { signingViews } from "./signing-views.js";
import { syntheticEntity } from "#test/helpers/entity.js";
import { renderedFrame } from "#test/helpers/frames.js";
import { pngWithProfile } from "#test/helpers/hostile-inputs.js";
import { pngBytes, syntheticGlb, syntheticZip, type SyntheticAnimationOptions, type SyntheticOptions } from "#test/helpers/synthetic.js";

const URN = `urn:decentraland:matic:collections-v2:0x${"ab".repeat(20)}:0`;
function recordingRenderer(): Renderer & { asked: CaptureRequest[] } {
  const asked: CaptureRequest[] = [];
  const size = manifest.rendering.imageSizePx;
  return {
    asked,
    buildId: "fake",
    capture: async (_input, requests) => {
      asked.push(...requests);
      const bytes = renderedFrame(size);
      return Promise.all(requests.map(async (request) => ({ request, bytes, sha256: await digest(bytes), width: size, height: size })));
    },
    stop: async () => {}
  };
}
const views = async (glb: SyntheticOptions | Uint8Array, kind: "wearable" | "emote" = "wearable") => {
  const renderer = recordingRenderer();
  const bytes = glb instanceof Uint8Array ? glb : await syntheticGlb(glb);
  const result = await signingViews(await syntheticEntity(await syntheticZip({ kind, glb: bytes }), URN), renderer, []);
  return { result, asked: renderer.asked };
};

const prop = { bones: 2 };
const avatar = (seconds: number): SyntheticAnimationOptions => ({ name: "Test_Avatar", seconds });
/** A prop bone that shows only between `from` and `to`. */
const flash = (from: number, to: number, targetNode = "Prop_Bone_0", seconds = 4): SyntheticAnimationOptions => ({
  name: "Test_Prop", seconds, targetNode, path: "scale", times: [0, from, from + 0.001, to, to + 0.001, seconds], values: [0, 0, 1, 1, 0, 0].flatMap((size) => [size, size, size])
});
const doc = async (options: SyntheticOptions) => (await parseGlb(await syntheticGlb(options))).doc;
const node = (model: Awaited<ReturnType<typeof doc>>, name: string) => model.getRoot().listNodes().find((other) => other.getName() === name)!;
const spans = (windows: Window[], from: number, to: number) => windows.some((window) => Math.abs(window[0] - from) < 0.02 && Math.abs(window[1] - to) < 0.02);

describe("randomMoments", () => {
  it("puts one moment in every half second of the clip, at times that change between runs", () => {
    const runs = [randomMoments(9.9, []), randomMoments(9.9, [])];
    for (const moments of runs) {
      assert.equal(moments.length, 20);
      // rounding can carry a moment onto the edge of its segment
      moments.forEach((fraction, i) => assert.ok(fraction * 20 >= i - 2e-3 && fraction * 20 <= i + 1 + 2e-3, `${fraction} in segment ${i}`));
    }
    assert.notDeepEqual(runs[0], runs[1]);
  });

  it("adds a moment inside every window the others missed, one for windows that overlap", () => {
    for (let run = 0; run < 20; run++) {
      const moments = randomMoments(4, [[1, 1.02], [1.01, 1.03], [3, 3.01]]).map((fraction) => fraction * 4);
      assert.ok(moments.some((time) => time > 0.999 && time < 1.031));
      assert.ok(moments.some((time) => time > 2.999 && time < 3.011));
      assert.ok(moments.length <= 10);
    }
  });
});

describe("propWindows", () => {
  const shown = (model: Awaited<ReturnType<typeof doc>>) => (propWindows(model, 4) as PropWindows).shown;

  it("finds the moment a prop is scaled up from nothing, whatever size it reaches at another", async () => {
    const huge: SyntheticAnimationOptions = { ...flash(2, 2.1), times: [0, 1, 1.01, 2, 2.001, 2.1, 2.101, 4], values: [0, 1000, 0, 0, 1, 1, 0, 0].flatMap((size) => [size, size, size]) };
    for (const clip of [flash(2, 2.1), huge]) {
      const windows = shown(await doc({ prop, animations: [avatar(4), clip] }));
      assert.ok(spans(windows, 2, 2.1), JSON.stringify(windows));
    }
  });

  it("counts a part as hidden while its parent is", async () => {
    const model = await doc({ prop, animations: [avatar(4), flash(1, 2), flash(1.9, 3, "Prop_Bone_1")] });
    node(model, "Prop_Bone_0").addChild(node(model, "Prop_Bone_1"));
    assert.ok(spans(shown(model), 1.9, 2));
  });

  it("measures a prop as it is drawn, with the scales its parents and its skin hold still", async () => {
    const animations = [avatar(4), { ...flash(2, 2.1), values: [0, 0, 0.001, 0.001, 0, 0].flatMap((size) => [size, size, size]) }];
    const model = await doc({ prop, animations });
    assert.deepEqual(shown(model), []);
    node(model, "Armature_Prop").setScale([1000, 1000, 1000]);
    assert.ok(spans(shown(model), 2, 2.1));

    const bound = await doc({ prop, animations });
    const matrix = [1000, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 1];
    node(bound, "prop_node").getSkin()!.setInverseBindMatrices(bound.createAccessor().setType("MAT4").setArray(new Float32Array([...matrix, ...matrix])));
    assert.ok(spans(shown(bound), 2, 2.1));
  });

  it("follows each clip that scales the same part", async () => {
    const still = { ...flash(2, 2.1), name: "Other_Prop", values: new Array<number>(18).fill(1) };
    assert.ok(spans(shown(await doc({ prop, animations: [avatar(4), still, flash(2, 2.1)] })), 2, 2.1));
  });

  it("finds when a prop moves far from where it starts and when it comes back", async () => {
    const times = [0, 1, 1.01, 2, 2.01, 4];
    const move: SyntheticAnimationOptions = { name: "Test_Prop", seconds: 4, targetNode: "Prop_Bone_0", times, values: [0, 0, 5, 5, 0, 0].flatMap((x) => [x, 0, 0]) };
    const { moved } = propWindows(await doc({ prop, animations: [avatar(4), move] }), 4) as PropWindows;
    for (const [from, to] of [[0, 1], [1, 2], [2, 4]]) assert.ok(spans(moved, from, to), JSON.stringify(moved));
  });

  it("gives up on a prop's scale animated along curves", async () => {
    const model = await doc({ prop, animations: [avatar(4), flash(2, 2.1)] });
    for (const sampler of model.getRoot().listAnimations()[1].listSamplers()) sampler.setInterpolation("CUBICSPLINE");
    assert.match(String(propWindows(model, 4)), /animated along curves/);
  });
});

describe("clipSeconds", () => {
  it("is the avatar's clip, and refuses a prop's that outlasts it", async () => {
    assert.equal(clipSeconds(await doc({ prop, animations: [flash(1, 2), avatar(4)] })), 4);
    assert.match(String(clipSeconds(await doc({ prop, animations: [avatar(2), flash(1, 2)] }))), /longer than the avatar's/);
  });
});

describe("signingViews", () => {
  it("draws a wearable's missing side, top and bottom, once for body shapes that share the model", async () => {
    const { asked, result } = await views({});
    assert.deepEqual(asked.map(({ id }) => id), ["BaseMale-avatar-270", "BaseMale-wearable-270", "BaseMale-wearable-000-above", "BaseMale-wearable-000-below"]);
    assert.equal(typeof result === "string" ? 0 : result.captures.length, 4);
  });

  it("keeps the green-skin and tint renders the checks drew out of what the listing review sees", async () => {
    const renderer = recordingRenderer();
    const entity = await syntheticEntity(await syntheticZip({ kind: "wearable", glb: await syntheticGlb({ materialName: "RGB_Hair_MAT" }) }), URN);
    const bytes = renderedFrame(manifest.rendering.imageSizePx);
    const drawn = [{}, { skin: "00ff00" }, { hair: manifest.rendering.tint.hair }].map((scene, n) => {
      const request = { id: `drawn-${n}`, key: `key-${n}`, bodyShape: "urn:decentraland:off-chain:base-avatars:BaseMale", view: "wearable", azimuthDegrees: 0, ...scene } as CaptureRequest;
      return { request, bytes, sha256: "", width: 1, height: 1 };
    });
    const result = await signingViews(entity, renderer, drawn);
    assert.ok(typeof result !== "string");
    const ids = result.captures.map(({ request }) => request.id);
    assert.ok(ids.includes("drawn-0"));
    assert.ok(!ids.includes("drawn-1") && !ids.includes("drawn-2"), ids.join(", "));
    assert.ok(renderer.asked.every(({ hair, skin }) => !hair && !skin));
  });

  it("shows the colour textures once each, without their profiles, and not the normal map", async () => {
    const painted = pngBytes(16, 16);
    const { result } = await views({ textureImages: [{ bytes: painted }, { slot: "emissive", bytes: pngWithProfile(new Uint8Array(40)) }, { slot: "normal", size: 32 }], extraMaterialDefs: [{ name: "Copy", textures: [{ bytes: painted }] }] });
    assert.ok(typeof result !== "string");
    assert.deepEqual(result.textures.map(({ id }) => id), ["texture-1", "texture-2"]);
    assert.ok(result.textures.every(({ bytes }) => !Buffer.from(bytes).includes("iCCP")));
  });

  it("shows a normal map that a material extension also uses, as it may be its colour", async () => {
    const model = await doc({ textureImages: [{ slot: "normal", size: 32 }] });
    const material = model.getRoot().listMaterials()[0];
    const specular = model.createExtension(KHRMaterialsSpecular).createSpecular().setSpecularColorTexture(material.getNormalTexture());
    material.setExtension("KHR_materials_specular", specular);
    const { result } = await views(await new WebIO().registerExtensions([KHRMaterialsSpecular]).writeBinary(model));
    assert.equal(typeof result === "string" ? result : result.textures.length, 1);
  });

  it("names a texture that cannot be shown", async () => {
    assert.match(String((await views({ textureImages: [{ bytes: new Uint8Array(40), mimeType: "image/webp" }] })).result), /could not be read as PNG or JPEG/);
    const { result, asked } = await views({ textureImages: [{ size: 2048 }], animations: [avatar(4)] }, "emote");
    assert.match(String(result), /is larger than the 1024 pixels/);
    assert.equal(asked.length, 0);
  });

  it("draws an emote from two opposite sides at each moment, a brief prop included", async () => {
    const { asked } = await views({ prop, animations: [avatar(4), flash(2, 2.1)] }, "emote");
    const sides = [...new Set(asked.map(({ azimuthDegrees }) => azimuthDegrees))];
    assert.deepEqual([sides.length, Math.abs(sides[0] - sides[1])], [2, 180]);
    assert.ok(asked.length >= 16 && asked.length <= 18, `${asked.length} renders`);
    assert.ok(asked.some(({ timeFraction }) => timeFraction! * 4 > 1.99 && timeFraction! * 4 < 2.11));
  });

  it("renders nothing for an emote that takes too many moments, and never counts a prop's moves against it", async () => {
    const times: number[] = [];
    const sizes: number[] = [];
    for (let i = 0; i < 100; i++) {
      times.push(i * 0.05, i * 0.05 + 0.001, i * 0.05 + 0.005, i * 0.05 + 0.006);
      sizes.push(0, 5, 5, 0);
    }
    const clip = (path: "scale" | "translation"): SyntheticOptions => ({ prop, animations: [avatar(5), { name: "Test_Prop", seconds: 5, targetNode: "Prop_Bone_0", path, times, values: sizes.flatMap((size) => [size, size, size]) }] });
    const { result, asked } = await views(clip("scale"), "emote");
    assert.match(String(result), /takes \d+ moments to see whole/);
    assert.equal(asked.length, 0);
    assert.equal((await views(clip("translation"), "emote")).asked.length, 20);
  });
});
