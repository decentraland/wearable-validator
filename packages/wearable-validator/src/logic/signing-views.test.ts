import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest } from "../manifest/index.js";
import type { CaptureRequest, Renderer } from "../types.js";
import { clipSeconds, randomMoments, visibleWindows } from "./clip-moments.js";
import { digest } from "./captures.js";
import { parseGlb } from "./gltf.js";
import { signingViews } from "./signing-views.js";
import { syntheticEntity } from "#test/helpers/entity.js";
import { renderedFrame } from "#test/helpers/frames.js";
import { pngWithProfile } from "#test/helpers/hostile-inputs.js";
import { pngBytes, syntheticGlb, syntheticZip, type SyntheticAnimationOptions, type SyntheticOptions } from "#test/helpers/synthetic.js";

const URN = `urn:decentraland:matic:collections-v2:0x${"ab".repeat(20)}:0`;
const prop = { bones: 2 };
const avatar = (seconds: number): SyntheticAnimationOptions => ({ name: "Test_Avatar", seconds });
/** A prop bone that shows only between `from` and `to`. */
const flash = (from: number, to: number, seconds = 4, targetNode = "Prop_Bone_0"): SyntheticAnimationOptions => ({
  name: "Test_Prop", seconds, targetNode, path: "scale", times: [0, from, from + 0.001, to, to + 0.001, seconds], values: [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0]
});
const doc = async (options: SyntheticOptions) => (await parseGlb(await syntheticGlb(options))).doc;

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
const views = async (glb: SyntheticOptions, kind: "wearable" | "emote" = "wearable") => {
  const renderer = recordingRenderer();
  const result = await signingViews(await syntheticEntity(await syntheticZip({ kind, glb: await syntheticGlb(glb) }), URN), renderer, []);
  return { result, asked: renderer.asked };
};

describe("randomMoments", () => {
  it("puts one moment in every half second of the clip, at times that change between runs", () => {
    const runs = [randomMoments(9.9, []), randomMoments(9.9, [])];
    for (const moments of runs) {
      assert.equal(moments.length, 20);
      moments.forEach((fraction, i) => assert.equal(Math.min(Math.floor(fraction * 20 + 1e-3), 19) === i || Math.floor(fraction * 20 - 1e-3) === i, true));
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

describe("visibleWindows", () => {
  it("finds the moment a prop is scaled up from nothing", async () => {
    const windows = visibleWindows(await doc({ prop, animations: [avatar(4), flash(2, 2.1)] }), 4);
    assert.equal(windows.length, 1);
    const [[from, to]] = windows as [number, number][];
    assert.ok(Math.abs(from - 2) < 0.02 && Math.abs(to - 2.1) < 0.02, `${from} to ${to}`);
  });

  it("counts a part as hidden while its parent is", async () => {
    const model = await doc({ prop, animations: [avatar(4), flash(1, 2), flash(1.9, 3, 4, "Prop_Bone_1")] });
    const [parent, child] = ["Prop_Bone_0", "Prop_Bone_1"].map((name) => model.getRoot().listNodes().find((node) => node.getName() === name)!);
    parent.addChild(child);
    const windows = visibleWindows(model, 4) as [number, number][];
    assert.ok(windows.some(([from, to]) => Math.abs(from - 1.9) < 0.02 && Math.abs(to - 2) < 0.02), JSON.stringify(windows));
  });

  it("gives up on a scale animated along curves", async () => {
    const model = await doc({ prop, animations: [avatar(4), flash(2, 2.1)] });
    for (const sampler of model.getRoot().listAnimations()[1].listSamplers()) sampler.setInterpolation("CUBICSPLINE");
    assert.match(String(visibleWindows(model, 4)), /animated along curves/);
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

  it("shows the colour textures once each, without their profiles, and not the normal map", async () => {
    const painted = pngBytes(16, 16);
    const { result } = await views({ textureImages: [{ bytes: painted }, { slot: "emissive", bytes: pngWithProfile(new Uint8Array(40)) }, { slot: "normal", size: 32 }], extraMaterialDefs: [{ name: "Copy", textures: [{ bytes: painted }] }] });
    assert.ok(typeof result !== "string");
    assert.deepEqual(result.textures.map(({ id }) => id), ["texture-1", "texture-2"]);
    assert.ok(result.textures.every(({ bytes }) => !Buffer.from(bytes).includes("iCCP")));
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
    assert.ok(asked.length >= 16 && asked.length <= 18);
    assert.ok(asked.some(({ timeFraction }) => timeFraction! * 4 > 1.99 && timeFraction! * 4 < 2.11));
  });

  it("renders nothing for an emote that takes too many moments", async () => {
    const times: number[] = [];
    const values: number[] = [];
    for (let i = 0; i < 100; i++) {
      times.push(i * 0.05, i * 0.05 + 0.001, i * 0.05 + 0.005, i * 0.05 + 0.006);
      values.push(0, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0);
    }
    const { result, asked } = await views({ prop, animations: [avatar(5), { name: "Test_Prop", seconds: 5, targetNode: "Prop_Bone_0", path: "scale", times, values }] }, "emote");
    assert.match(String(result), /takes \d+ moments to see whole/);
    assert.equal(asked.length, 0);
  });
});
