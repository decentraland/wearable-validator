import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest } from "../manifest/index.js";
import type { CaptureRequest, Renderer } from "../types.js";
import { digest } from "./captures.js";
import { randomMoments, signingViews } from "./signing-views.js";
import { syntheticEntity } from "#test/helpers/entity.js";
import { renderedFrame } from "#test/helpers/frames.js";
import { pngWithProfile } from "#test/helpers/hostile-inputs.js";
import { pngBytes, syntheticGlb, syntheticZip, type SyntheticOptions } from "#test/helpers/synthetic.js";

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
const views = async (glb: SyntheticOptions, kind: "wearable" | "emote" = "wearable") => {
  const renderer = recordingRenderer();
  const result = await signingViews(await syntheticEntity(await syntheticZip({ kind, glb: await syntheticGlb(glb) }), URN), renderer, []);
  return { result, asked: renderer.asked };
};

describe("randomMoments", () => {
  it("puts one moment in every half second of the clip, at times that change between runs", () => {
    const runs = [randomMoments(9.9), randomMoments(9.9)];
    for (const moments of runs) {
      assert.equal(moments.length, 20);
      // rounding can carry a moment onto the edge of its segment
      moments.forEach((fraction, i) => assert.ok(fraction * 20 >= i - 2e-3 && fraction * 20 <= i + 1 + 2e-3, `${fraction} in segment ${i}`));
    }
    assert.notDeepEqual(runs[0], runs[1]);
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
  });

  it("draws an emote without a prop from two opposite sides at each moment", async () => {
    const { asked, result } = await views({ withoutGeometry: true, animation: { name: "Test_Avatar", seconds: 4 } }, "emote");
    const sides = [...new Set(asked.map(({ azimuthDegrees }) => azimuthDegrees))];
    assert.deepEqual([asked.length, sides.length, Math.abs(sides[0] - sides[1])], [16, 2, 180]);
    assert.ok(typeof result !== "string" && result.textures.length === 0);
  });
});
