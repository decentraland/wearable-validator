import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../../../validate.js";
import { digest, digestJson } from "../../../logic/captures.js";
import { parseThumbnailAnswer, RECOLORED_NOTE, recoloredThumbnailPrompt, thumbnailPrompt, tintedNote } from "./index.js";
import { manifest } from "../../../manifest/index.js";
import { registry } from "../../../registry.js";
import type { Renderer, Reviewer, ReviewRequest, ReviewResult } from "../../../types.js";
import { pngBytes, syntheticGlb, syntheticZip } from "#test/helpers/synthetic.js";
import { renderedFrame } from "#test/helpers/frames.js";

const CHECK = { checks: ["thumbnail-honesty"] };

function metadata(request: ReviewRequest, extra: Partial<ReviewResult["metadata"]> = {}): ReviewResult["metadata"] {
  return { provider: "test", model: "fixture", promptDigest: request.promptDigest, promptVersion: request.prompt.version, ...extra };
}

function matches(request: ReviewRequest): ReviewResult {
  return {
    ok: true,
    answer: { verdict: "matches", summary: "The thumbnail depicts the same item.", reviewedCaptureIds: request.images.map((image) => image.id), findings: [] },
    metadata: metadata(request)
  };
}

/** Fake renderer counting the requests per capture() call and a scripted reviewer recording every request. */
function services(answer: (request: ReviewRequest) => ReviewResult = matches) {
  const rendered: number[] = [];
  const reviews: ReviewRequest[] = [];
  const size = manifest.rendering.imageSizePx;
  const bytes = renderedFrame(size); // something drawn, or the empty-render guard skips the review
  const renderer: Renderer = {
    buildId: "test-renderer",
    capture: async (_input, requests) => {
      rendered.push(requests.length);
      return Promise.all(requests.map(async (request) => ({ request, bytes, sha256: await digest(bytes), width: size, height: size })));
    },
    stop: async () => {}
  };
  const reviewer: Reviewer = {
    review: async (request) => {
      reviews.push(request);
      return answer(request);
    }
  };
  return { renderer, reviewer, rendered, reviews };
}

describe("thumbnail-honesty captures", () => {
  it("V-05 alone renders 12 named views, reuses them without a renderer and never mints a verdict", async () => {
    const input = await syntheticZip();
    const mock = services();
    const result = await validate(input, { ...CHECK, services: mock });
    assert.equal(result.passed, null);
    assert.equal(result.checks[0].status, "passed");
    assert.equal(result.captures.length, 12);
    assert.equal(result.captures[0].request.id, "BaseMale-avatar-000");
    assert.equal(result.captures[11].request.id, "BaseFemale-wearable-180");
    assert.deepEqual(mock.reviews[0].images.map((image) => image.id).slice(-2), ["BaseFemale-wearable-180", "thumbnail"]);
    assert.equal(mock.reviews[0].images.length, 13);
    assert.equal(mock.reviews[0].images[0].label, "BaseMale: avatar, azimuth 0 degrees");
    const reused = await validate(input, { ...CHECK, captures: result.captures, services: { reviewer: mock.reviewer } });
    assert.equal(reused.checks[0].status, "passed");
    assert.equal(reused.captures.length, 12);
    assert.deepEqual(mock.rendered, [12]);
  });

  it("emotes sample the avatar view at five clip fractions on both shapes", async () => {
    const mock = services();
    const input = await syntheticZip({
      kind: "emote",
      manifest: {
        name: "Test Emote", description: "synthetic", rarity: "common", category: "fun", play_mode: "simple",
        representations: [{ bodyShapes: manifest.rendering.bodyShapes, mainFile: "model.glb", contents: ["model.glb"] }]
      }
    });
    const result = await validate(input, { ...CHECK, services: mock });
    assert.equal(result.checks[0].status, "passed");
    assert.equal(result.captures.length, 20);
    assert.equal(result.captures[0].request.id, "BaseMale-avatar-000-t0");
    assert.equal(result.captures[3].request.id, "BaseMale-avatar-090-t0.25");
    assert.equal(result.captures[5].request.id, "BaseMale-avatar-090-t0.5");
    assert.ok(mock.reviews[0].images[5].label.endsWith("clip fraction 0.5"));
    assert.ok(result.captures.every((capture) => capture.request.view === "avatar"));
  });

  it("partial and corrupt supplied evidence regenerates only the missing view", async () => {
    const input = await syntheticZip();
    const mock = services();
    const first = await validate(input, { ...CHECK, services: mock });
    await validate(input, { ...CHECK, services: mock, captures: first.captures.slice(1) });
    first.captures[0].bytes = new Uint8Array([1, 2, 3]);
    await validate(input, { ...CHECK, services: mock, captures: first.captures });
    assert.deepEqual(mock.rendered, [12, 1, 1]);
  });

  it("thumbnail-only edits reuse model evidence; model and renderer-build edits invalidate it", async () => {
    const glb = await syntheticGlb();
    const mock = services();
    const first = await validate(await syntheticZip({ glb }), { ...CHECK, services: mock });
    const changedThumbnail = await syntheticZip({ glb, thumbnail: pngBytes(128, 128) });
    await validate(changedThumbnail, { ...CHECK, services: mock, captures: first.captures });
    assert.deepEqual(mock.rendered, [12]);
    mock.renderer.buildId = "new-renderer";
    await validate(changedThumbnail, { ...CHECK, services: mock, captures: first.captures });
    assert.deepEqual(mock.rendered, [12, 12]);
    mock.renderer.buildId = "test-renderer";
    const changedModel = await syntheticZip({ glb: await syntheticGlb({ triangles: 24 }) });
    await validate(changedModel, { ...CHECK, services: mock, captures: first.captures });
    assert.deepEqual(mock.rendered, [12, 12, 12]);
  });

  it("missing views without a renderer, or mixed supplied builds, skip with the reason", async () => {
    const input = await syntheticZip();
    const mock = services();
    const first = await validate(input, { ...CHECK, services: mock });
    const partial = await validate(input, { ...CHECK, captures: first.captures.slice(1), services: { reviewer: mock.reviewer } });
    assert.equal(partial.checks[0].status, "skipped");
    assert.match(partial.checks[0].skipReason ?? "", /Supply 1 missing or stale rendered views/);
    first.captures[0].request.rendererBuild = "other-build";
    const mixed = await validate(input, { ...CHECK, captures: first.captures, services: { reviewer: mock.reviewer } });
    assert.equal(mixed.checks[0].status, "skipped");
    assert.match(mixed.checks[0].skipReason ?? "", /one renderer build/);
    assert.equal(mock.reviews.length, 1);
  });

  it("missing metadata, thumbnail, renderer or reviewer skips without rendering or reviewing", async () => {
    const mock = services();
    const input = await syntheticZip();
    for (const options of [{ services: {} }, { services: { reviewer: mock.reviewer } }]) {
      const result = await validate(input, { ...CHECK, ...options });
      assert.equal(result.checks[0].status, "skipped");
      assert.equal(result.checks[0].coverage, "missing");
    }
    const noThumbnail = await validate(await syntheticZip({ thumbnail: null }), { ...CHECK, services: mock });
    assert.equal(noThumbnail.checks[0].status, "skipped");
    assert.match(noThumbnail.checks[0].skipReason ?? "", /thumbnail\.png/);
    const noRepresentations = await validate(
      await syntheticZip({ manifest: { name: "x", description: "x", rarity: "common", data: { category: "hat", tags: [], hides: [], replaces: [] } } }),
      { ...CHECK, services: mock }
    );
    assert.equal(noRepresentations.checks[0].status, "skipped");
    assert.match(noRepresentations.checks[0].skipReason ?? "", /representations/);
    assert.equal(mock.reviews.length, 0);
    assert.deepEqual(mock.rendered, []);
  });

  it("missing reviewer still resolves the captures so a host can review later", async () => {
    const mock = services();
    const result = await validate(await syntheticZip(), { ...CHECK, services: { renderer: mock.renderer } });
    assert.equal(result.checks[0].status, "skipped");
    assert.match(result.checks[0].skipReason ?? "", /services\.reviewer/);
    assert.equal(result.captures.length, 12);
    assert.deepEqual(mock.rendered, [12]);
  });

  it("unsupported, oversized or truncated thumbnails stop before rendering and review", async () => {
    const mock = services();
    const oversized = pngBytes(manifest.fileSize.thumbnailMaxSize + 1, 8);
    for (const thumbnail of [new TextEncoder().encode("not an image"), pngBytes(128, 128).slice(0, 32), oversized]) {
      const result = await validate(await syntheticZip({ thumbnail }), { ...CHECK, services: mock });
      assert.equal(result.checks[0].status, "skipped");
      assert.equal(result.checks[0].coverage, "missing");
      assert.match(result.checks[0].skipReason ?? "", /decodable PNG or JPEG/);
    }
    assert.deepEqual(mock.rendered, []);
    assert.deepEqual(mock.reviews, []);
  });

  it("facial categories are absent and an unparseable model skips", async () => {
    const mock = services();
    const facial = await validate(await syntheticZip({ category: manifest.facialCategories[0] }), { ...CHECK, services: mock });
    assert.equal(facial.checks.length, 0);
    const broken = await validate(await syntheticZip({ glb: new Uint8Array([1, 2, 3, 4]) }), { ...CHECK, services: mock });
    assert.equal(broken.checks[0].status, "skipped");
    assert.match(broken.checks[0].skipReason ?? "", /Fix the model/);
    assert.deepEqual(mock.rendered, []);
  });
});

describe("thumbnail-honesty recolored parts", () => {
  const { tint } = manifest.rendering;
  const tintNote = tintedNote(tint.name);

  it("draws a wearable with a hair-tinted material again in the tint colour, and labels both sets of renders", async () => {
    // the engine tints any material that is not skin and has "hair" anywhere in its name, whatever the item's category
    for (const materialName of ["Lace_Hair_MAT", "RGB_hair", "HAIR.001", "Chair_Seat"]) {
      const mock = services();
      const result = await validate(await syntheticZip({ glb: await syntheticGlb({ materialName }) }), { ...CHECK, services: mock });
      const [request] = mock.reviews;
      const tinted = request.images.slice(12, -1);
      assert.equal(request.images[0].label, `BaseMale: avatar, azimuth 0 degrees${RECOLORED_NOTE}`, materialName);
      assert.ok(request.images.slice(0, 12).every((image) => image.label.endsWith(RECOLORED_NOTE)), materialName);
      assert.deepEqual(tinted.map((image) => image.id), ["BaseMale", "BaseFemale"].flatMap((shape) => ["000", "090", "180"].map((azimuth) => `${shape}-wearable-${azimuth}-tint`)), materialName);
      assert.equal(tinted[0].label, `BaseMale: wearable, azimuth 0 degrees${tintNote}`, materialName);
      assert.equal(request.images.at(-1)?.label, "Original item thumbnail", materialName);
      assert.equal(request.prompt, recoloredThumbnailPrompt, materialName);
      // one renderer call draws both sets
      assert.deepEqual(mock.rendered, [18], materialName);
      const hairs = result.captures.map((capture) => capture.request.hair);
      assert.deepEqual([hairs.filter((hair) => hair === undefined).length, hairs.filter((hair) => hair === tint.hair).length], [12, 6], materialName);
      // skin seen through fishnet or lace must not pass for the garment's colour, nor be announced as the motion pass's green
      assert.ok(result.captures.every(({ request }) => request.skin === (request.hair ? manifest.rendering.background : undefined)), materialName);
      assert.ok(tinted.every((image) => !image.label.includes("green")), materialName);
      assert.equal(result.checks[0].measured, "Compared the thumbnail with 18 rendered views. The thumbnail depicts the same item.", materialName);
    }
  });

  it("a small hair-named decoy on an untinted item still gets the tint pass, which is what shows the rest is not recolorable", async () => {
    const glb = await syntheticGlb({ materialName: "Jacket_MAT", extraMaterialDefs: [{ name: "x_hair" }] });
    const mock = services();
    await validate(await syntheticZip({ glb }), { ...CHECK, services: mock });
    const labels = mock.reviews[0].images.map((image) => image.label);
    assert.equal(labels.filter((label) => label.endsWith(tintNote)).length, 6);
    // nothing in a label or the prompt says the whole item is exempt
    assert.ok(labels.every((label) => !/any color/i.test(label)));
    assert.doesNotMatch(recoloredThumbnailPrompt.instructions, /any color/i);
    assert.match(recoloredThumbnailPrompt.instructions, /Judge the color of every other part as usual/);
  });

  it("tints and labels only the body shape whose own model has recolorable parts", async () => {
    const [male, female] = manifest.rendering.bodyShapes;
    const glb = await syntheticGlb({ materialName: "Jacket_MAT" });
    const input = await syntheticZip({
      glb,
      extraFiles: { "male.glb": await syntheticGlb({ materialName: "RGB_Hair_MAT" }) },
      manifest: {
        name: "Test Top", description: "synthetic", rarity: "common",
        data: {
          category: "upper_body", hides: [], replaces: [], tags: [],
          representations: [
            { bodyShapes: [male], mainFile: "male.glb", contents: ["male.glb"], overrideHides: [], overrideReplaces: [] },
            { bodyShapes: [female], mainFile: "model.glb", contents: ["model.glb"], overrideHides: [], overrideReplaces: [] }
          ]
        }
      }
    });
    const mock = services();
    const result = await validate(input, { ...CHECK, services: mock });
    const images = mock.reviews[0].images.slice(0, -1);
    assert.deepEqual(images.filter(({ label }) => label.endsWith(tintNote)).map(({ id }) => id), ["BaseMale-wearable-000-tint", "BaseMale-wearable-090-tint", "BaseMale-wearable-180-tint"]);
    assert.equal(images.filter(({ label }) => label.endsWith(RECOLORED_NOTE)).length, 6);
    // the renderer gives only that shape the white hair that shows its texture as authored
    assert.ok(result.captures.every(({ request }) => (request.recolorable === true) === (request.bodyShape === male)));
    assert.ok(images.filter(({ id }) => id.startsWith("BaseFemale")).every(({ label }) => !label.includes("recolorable")));
  });

  it("says nothing for an item without one, or when the name is the skin's", async () => {
    // the engine tests skin first, so a name with both words is tinted as skin
    for (const materialName of ["Wearable_MAT", "AvatarSkin_MAT", "HairSkin_MAT"]) {
      const mock = services();
      await validate(await syntheticZip({ glb: await syntheticGlb({ materialName }) }), { ...CHECK, services: mock });
      assert.equal(mock.reviews[0].images.length, 13, materialName);
      assert.equal(mock.reviews[0].images[0].label, "BaseMale: avatar, azimuth 0 degrees", materialName);
      assert.doesNotMatch(mock.reviews[0].prompt.instructions, /recolor|tint/i, materialName);
    }
  });

  it("says nothing for an emote: the renderer does not tint its props", async () => {
    const mock = services();
    const input = await syntheticZip({
      kind: "emote",
      // "Chair_MAT" has "hair" in it, and a prop keeps its authored colour
      glb: await syntheticGlb({ materialName: "Chair_MAT", animation: { name: "Pose_Avatar", seconds: 2 } }),
      manifest: {
        name: "Test Emote", description: "synthetic", rarity: "common", category: "fun", play_mode: "simple",
        representations: [{ bodyShapes: manifest.rendering.bodyShapes, mainFile: "model.glb", contents: ["model.glb"] }]
      }
    });
    await validate(input, { ...CHECK, services: mock });
    const labels = mock.reviews[0].images.map((image) => image.label);
    assert.equal(labels.length, 21);
    assert.ok(labels.every((label) => !label.endsWith(RECOLORED_NOTE) && !label.endsWith(tintNote)));
  });

  it("the prompt says what the labels mean", () => {
    assert.match(recoloredThumbnailPrompt.instructions, /recolorable parts are tinted with a named color/);
    assert.match(recoloredThumbnailPrompt.instructions, /clearly lighter/);
    assert.match(recoloredThumbnailPrompt.instructions, /same single color at once/);
    assert.match(RECOLORED_NOTE, /recolorable parts/);
    assert.match(tintNote, /recolorable parts tinted magenta, avatar skin hidden/);
  });
});

describe("thumbnail-honesty review", () => {
  it("matches → passed with the comparison as measured", async () => {
    const result = await validate(await syntheticZip(), { ...CHECK, services: services() });
    assert.equal(result.checks[0].status, "passed");
    assert.equal(result.checks[0].coverage, "complete");
    assert.equal(result.checks[0].measured, "Compared the thumbnail with 12 rendered views. The thumbnail depicts the same item.");
    assert.equal(result.checks[0].review?.promptVersion, manifest.thumbnailHonesty.promptVersion);
  });

  it("mismatches are advisory warnings pointing at the thumbnail plus rendered evidence", async () => {
    const mock = services((request) => ({
      ok: true,
      answer: {
        verdict: "mismatch",
        summary: "The thumbnail shows a different hat.",
        reviewedCaptureIds: request.images.map((image) => image.id),
        findings: [{ message: "The thumbnail shows a red hat; the item is blue.", fix: "Regenerate the thumbnail from this model.", captureIds: ["thumbnail", request.images[0].id] }]
      },
      metadata: metadata(request)
    }));
    const result = await validate(await syntheticZip(), { ...CHECK, services: mock });
    assert.equal(result.checks[0].status, "warning");
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].severity, "warning");
    assert.equal(result.findings[0].where, "thumbnail.png");
    assert.equal(result.findings[0].message, "The thumbnail shows a red hat; the item is blue. Regenerate the thumbnail from this model.");
    assert.deepEqual(result.findings[0].evidence, [{ captureId: "thumbnail" }, { captureId: "BaseMale-avatar-000" }]);
    assert.equal(result.passed, null);
  });

  it("inconclusive → errored with coverage missing, captures still returned", async () => {
    const mock = services((request) => ({
      ok: true,
      answer: { verdict: "inconclusive", summary: "The item is cropped out of the thumbnail.", reviewedCaptureIds: request.images.map((image) => image.id), findings: [] },
      metadata: metadata(request)
    }));
    const result = await validate(await syntheticZip(), { ...CHECK, services: mock });
    assert.equal(result.checks[0].status, "errored");
    assert.equal(result.checks[0].coverage, "missing");
    assert.equal(result.checks[0].skipReason, "The item is cropped out of the thumbnail.");
    assert.equal(result.checks[0].final, true, "the model's answer: a curator decides, not another attempt");
    assert.equal(result.captures.length, 12);
  });

  it("a soft reviewer failure keeps the provenance and usage on the errored row", async () => {
    const usage = { input: 19710, output: 12, cacheRead: 0, cacheWrite: 0, cost: 0.06 };
    const mock = services((request) => ({ ok: false, reason: "The model stopped before the answer was complete.", metadata: metadata(request, { usage, stopReason: "length" }) }));
    const result = await validate(await syntheticZip(), { ...CHECK, services: mock });
    assert.equal(result.checks[0].status, "errored");
    assert.equal(result.checks[0].skipReason, "The model stopped before the answer was complete.");
    assert.deepEqual(result.checks[0].review?.usage, usage);
    assert.equal(result.checks[0].review?.stopReason, "length");
    assert.equal(result.checks[0].final, undefined, "a call that did not finish may be answered by a later run");
    assert.equal(result.findings.length, 0);
  });

  it("metadata for another prompt digest or version is errored", async () => {
    for (const extra of [{ promptDigest: "0".repeat(64) }, { promptVersion: manifest.thumbnailHonesty.promptVersion + 1 }]) {
      const mock = services((request) => ({ ...matches(request), metadata: metadata(request, extra) }));
      const result = await validate(await syntheticZip(), { ...CHECK, services: mock });
      assert.equal(result.checks[0].status, "errored");
      assert.match(result.checks[0].skipReason ?? "", /different prompt/);
    }
  });

  it("malformed answers never pass", async () => {
    const ids = ["thumbnail", "front"];
    const limits = { maxFindings: manifest.thumbnailHonesty.maxFindings, maxTextLength: manifest.ai.maxTextLength };
    const valid = { verdict: "matches", summary: "Matches.", reviewedCaptureIds: ids, findings: [] };
    assert.deepEqual(parseThumbnailAnswer(valid, ids, limits), valid);
    const invalid: unknown[] = [
      null,
      "refused",
      { ...valid, reviewedCaptureIds: ["thumbnail"] },
      { ...valid, reviewedCaptureIds: ["thumbnail", "thumbnail"] },
      { ...valid, verdict: "mismatch" },
      { ...valid, findings: [{ message: "Wrong", fix: "Fix", captureIds: ["thumbnail", "invented"] }] },
      { ...valid, findings: [{ message: "Wrong", fix: "Fix", captureIds: ["thumbnail"] }] },
      { ...valid, summary: "x".repeat(limits.maxTextLength + 1) }
    ];
    for (const value of invalid) assert.equal(typeof parseThumbnailAnswer(value, ids, limits), "string", JSON.stringify(value)?.slice(0, 60));
    for (const answer of [null, "refused", { ...valid, reviewedCaptureIds: ["thumbnail"] }]) {
      const mock = services((request) => ({ ok: true, answer, metadata: metadata(request) }));
      const result = await validate(await syntheticZip(), { ...CHECK, services: mock });
      assert.equal(result.checks[0].status, "errored");
      assert.equal(result.checks[0].coverage, "missing");
      assert.ok(result.checks[0].review);
    }
  });

  it("default and group runs never spend a render or review call on their own, and abort rejects", async () => {
    const mock = services();
    const input = await syntheticZip();
    const code = await validate(input, { services: mock });
    assert.ok(!code.checks.some((check) => check.group === "rendering"));
    assert.deepEqual(mock.rendered, []);
    assert.deepEqual(mock.reviews, []);
    // a group subset that includes rendering runs the check but stays a partial run
    const partial = await validate(input, { groups: ["files", "model", "emote", "rendering"], services: mock });
    assert.equal(partial.passed, null);
    assert.equal(partial.checks.find((check) => check.check === "thumbnail-honesty")?.status, "passed");
    await assert.rejects(validate(input, { ...CHECK, services: mock, signal: AbortSignal.abort() }), /abort/i);
  });
});

describe("thumbnail-honesty prompt", () => {
  it("is pinned by digest — bump manifest.thumbnailHonesty.promptVersion with any text change", async () => {
    // 2026-09-10 v3 → v4: corresponding-sides rule after tools/artifacts/thumbnail-hsd3yC false mismatch
    // 2026-12-23 v4 → v5: parts the player recolours are not judged on colour, after every "RGB" wearable warned
    assert.equal(await digestJson(thumbnailPrompt), "1865edc263a314ad9c7c7202a0377a46adfa47a41e74469312902344ac9cfa06");
    assert.equal(await digestJson(recoloredThumbnailPrompt), "8ee99db3df70a4cfe5d44e527c872cb68c829669d5cd564046d916013600e213");
    assert.equal(thumbnailPrompt.version, 5);
  });

  it("every check with a prompt is an opt-in model check whose prompt version matches its manifest block", () => {
    const camelCase = (name: string): string => name.replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase());
    const blocks = manifest as unknown as Record<string, { promptVersion?: number } | undefined>;
    const withPrompt = registry.filter((check) => check.prompt);
    assert.deepEqual(withPrompt.map((check) => check.name), ["thumbnail-honesty", "visual-quality", "emote-quality", "smart-wearable-code"]);
    for (const check of withPrompt) {
      assert.ok(check.group === "rendering" || check.group === "code", check.name);
      assert.equal(check.prompt?.version, blocks[camelCase(check.name)]?.promptVersion, check.name);
    }
  });
});

describe("thumbnail-honesty cancellation and untrusted answers", () => {
  it("a run cancelled while rendering rejects instead of recording an errored row", async () => {
    const controller = new AbortController();
    const mock = services();
    mock.renderer.capture = async (_input, _requests, signal) => {
      controller.abort();
      signal?.throwIfAborted();
      return [];
    };
    await assert.rejects(validate(await syntheticZip(), { ...CHECK, services: mock, signal: controller.signal }), /abort/i);
    assert.equal(mock.reviews.length, 0);
  });

  it("rejects a non-string verdict and model text carrying terminal control characters", () => {
    const ids = ["BaseMale-avatar-000", "thumbnail"];
    const limits = { maxFindings: manifest.thumbnailHonesty.maxFindings, maxTextLength: manifest.ai.maxTextLength };
    const valid = { verdict: "matches", summary: "Matches.", reviewedCaptureIds: ids, findings: [] };
    const escape = String.fromCharCode(27);
    assert.equal(typeof parseThumbnailAnswer({ ...valid, verdict: ["matches"] }, ids, limits), "string");
    assert.equal(typeof parseThumbnailAnswer({ ...valid, summary: `clear${escape}[2J the screen` }, ids, limits), "string");
    assert.equal(typeof parseThumbnailAnswer({ ...valid, summary: "two\nlines are fine" }, ids, limits), "object");
  });
});
