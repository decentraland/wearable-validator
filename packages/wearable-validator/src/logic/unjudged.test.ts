import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { decode as decodePng, encode as encodePng } from "fast-png";
import { manifest } from "../manifest/index.js";
import { unjudgedParts } from "./unjudged.js";
import { showsOnlyThumbnail } from "./rarity-image.js";
import { syntheticEntity, type SyntheticEntity } from "#test/helpers/entity.js";
import { patchGlbJson } from "#test/helpers/glb-json.js";
import { pngChunk } from "#test/helpers/hostile-inputs.js";
import { animatedPngBytes, pngBytes, rarityImageBytes, syntheticGlb, syntheticZip } from "#test/helpers/synthetic.js";

const URN = `urn:decentraland:matic:collections-v2:0x${"ab".repeat(20)}:0`;
const bytes = new TextEncoder().encode("anything");

const CLIP = { name: "Pose_Avatar", seconds: 2 };

let wearable: SyntheticEntity;
let emote: SyntheticEntity;
before(async () => {
  wearable = await syntheticEntity(await syntheticZip(), URN);
  emote = await syntheticEntity(await syntheticZip({ kind: "emote", glb: await syntheticGlb({ withoutGeometry: true, animation: CLIP }) }), URN);
});

const withFile = (entity: SyntheticEntity, file: string, content = bytes, hash = `hash-of-${file}`): SyntheticEntity => ({
  ...entity,
  files: new Map(entity.files).set(file, content),
  content: [...entity.content.filter((entry) => entry.file !== file), { file, hash }]
});
const withData = (entity: SyntheticEntity, field: "data" | "emoteDataADR74", extra: object): SyntheticEntity => ({ ...entity, metadata: { ...entity.metadata, [field]: { ...(entity.metadata[field] as object), ...extra } } });

describe("unjudgedParts", () => {
  it("finds nothing in an ordinary wearable or emote", () => {
    assert.deepEqual(unjudgedParts(wearable, []), []);
    assert.deepEqual(unjudgedParts(emote, [{ check: "duration" }]), []);
  });

  it("names a file no check reads, declared by a representation or not", () => {
    const declared = withData(withFile(wearable, "extra.glb"), "data", {
      representations: [{ ...((wearable.metadata.data as { representations: object[] }).representations[0]), contents: ["model.glb", "extra.glb"] }]
    });
    for (const entity of [withFile(wearable, "extra.glb"), declared]) assert.deepEqual(unjudgedParts(entity, []), ['no check reads "extra.glb"']);
  });

  it("takes a copy of a judged file as judged", () => {
    const { hash } = wearable.content.find(({ file }) => file === "model.glb")!;
    assert.deepEqual(unjudgedParts(withFile(wearable, "female/model.glb", wearable.files.get("model.glb"), hash), []), []);
  });

  it("names a sound, which is measured but never listened to", () => {
    assert.deepEqual(unjudgedParts(withFile(emote, "male/song.mp3"), []), ['no check listens to "male/song.mp3"']);
  });

  it("names code even when it is a copy of a judged file", () => {
    const { hash } = wearable.content.find(({ file }) => file === "model.glb")!;
    for (const file of ["bin/game.js", "male/bin/index.JS", "male/scene.json"]) assert.match(unjudgedParts(withFile(wearable, file, bytes, hash), []).join(), /smart wearable/);
  });

  it("names an emote that holds any geometry, drawn by a scene or not, or a model that cannot be read", async () => {
    const withModel = (model: Uint8Array) => unjudgedParts({ ...emote, files: new Map(emote.files).set("model.glb", model) }, []).join();
    const bare = await syntheticGlb({ withoutGeometry: true, animation: CLIP });
    assert.equal(withModel(bare), "");
    const orphan = patchGlbJson(bare, (json) => void (json.meshes = [{ primitives: [{ attributes: {} }] }]));
    for (const model of [await syntheticGlb({ prop: {}, animation: CLIP }), await syntheticGlb({ animation: CLIP }), orphan, bytes]) assert.match(withModel(model), /draws its own geometry, or its model could not be read/);
  });

  it("names a social emote once, by any of its fields", () => {
    for (const extra of [{ outcomes: [] }, { startAnimation: {} }, { randomizeOutcomes: true }]) {
      assert.deepEqual(unjudgedParts(withData(emote, "emoteDataADR74", extra), []), ["social emote: its outcomes and second avatar are not rendered"]);
    }
  });

  it("names metadata the schema lets through and no check reads, at any level", () => {
    const i18n = { ...wearable, metadata: { ...wearable.metadata, i18n: [{ code: "en", text: "Hat", note: "x" }] } };
    assert.deepEqual(unjudgedParts({ ...wearable, metadata: { ...wearable.metadata, menuBarIcon: "x.png" } }, []), ["no check reads the metadata field menuBarIcon"]);
    assert.deepEqual(unjudgedParts(withData(wearable, "data", { requiredPermissions: ["USE_WEB3_API"] }), []), ["no check reads the metadata field data.requiredPermissions"]);
    assert.deepEqual(unjudgedParts(i18n, []), ["no check reads the metadata field i18n.note"]);
  });

  it("names a rarity image that is missing, animated or not the thumbnail's", () => {
    const image = wearable.files.get("image.png")!;
    const missing = { ...wearable, files: new Map([...wearable.files].filter(([file]) => file !== "image.png")) };
    assert.match(unjudgedParts(missing, []).join(), /"image.png" is missing/);
    assert.deepEqual(unjudgedParts(withFile(wearable, "image.png", animatedPngBytes(image)), []), ["the rarity image is animated and only its still image was judged"]);
    assert.deepEqual(unjudgedParts(withFile(wearable, "image.png", rarityImageBytes(wearable.files.get("thumbnail.png")!, "common", 32)), []), ['the rarity image "image.png" is not the thumbnail over its rarity\'s background']);
  });

  it("names a chunk that can repaint the thumbnail or the rarity image in a browser, and lets harmless ones through", () => {
    const withChunk = (file: string, type: string) => {
      const png = wearable.files.get(file)!;
      const files = new Map(wearable.files).set(file, Buffer.concat([png.subarray(0, 33), pngChunk(type, new Uint8Array(4)), png.subarray(33)]));
      return unjudgedParts({ ...wearable, files }, []);
    };
    for (const type of ["iCCP", "gAMA", "cHRM", "cICP", "tEXt", "eXIf"]) {
      assert.deepEqual(withChunk("image.png", type), [`the rarity image holds ${type}, which can change how a browser shows it`]);
      assert.deepEqual(withChunk("thumbnail.png", type), [`the thumbnail holds ${type}, which can change how a browser shows it`]);
    }
    for (const type of ["sRGB", "bKGD", "pHYs"]) assert.deepEqual(withChunk("image.png", type), []);
  });

  it("names a thumbnail the model would not read in full", () => {
    const large = pngBytes(manifest.signing.maxImageEdge + 1, 8);
    assert.match(unjudgedParts({ ...wearable, files: new Map(wearable.files).set("thumbnail.png", large) }, []).join(), /the thumbnail is larger than the 1024 pixels/);
  });

  it("names an animated thumbnail", () => {
    const { files } = withFile(wearable, "thumbnail.png", animatedPngBytes(wearable.files.get("thumbnail.png")!));
    assert.deepEqual(unjudgedParts({ ...wearable, files }, []), ["the thumbnail is animated and only its still image was judged"]);
  });

  it("names what a check warned it could not vouch for, though the item passes", () => {
    assert.match(unjudgedParts(wearable, [{ check: "thumbnail-honesty" }]).join(), /may not show the item/);
    assert.match(unjudgedParts(wearable, [{ check: "qr-code" }]).join(), /not scanned for QR codes/);
  });
});

describe("showsOnlyThumbnail", () => {
  const thumbnail = pngBytes(256, 256);

  it("accepts the Builder's drawing at another size than the thumbnail's", () => {
    assert.ok(showsOnlyThumbnail(rarityImageBytes(pngBytes(512, 512, true), "epic"), pngBytes(1024, 1024, true), "epic"));
    assert.ok(showsOnlyThumbnail(rarityImageBytes(pngBytes(512, 512, true), "epic"), pngBytes(256, 256, true), "epic"));
  });

  it("refuses hairline text, which no average notices", () => {
    const image = rarityImageBytes(pngBytes(512, 512, true), "common");
    const png = decodePng(image);
    // 20 strokes, 1 pixel wide and 10 long
    for (let stroke = 0; stroke < 20; stroke++) for (let y = 250; y < 260; y++) for (let c = 0; c < 3; c++) {
      const at = (y * png.width + 100 + stroke * 8) * png.channels + c;
      png.data[at] = (png.data[at] + 128) % 256;
    }
    assert.ok(showsOnlyThumbnail(image, pngBytes(512, 512, true), "common"));
    assert.ok(!showsOnlyThumbnail(encodePng({ ...png, data: png.data }), pngBytes(512, 512, true), "common"));
  });

  it("refuses another rarity's background where the thumbnail is transparent", () => {
    const empty = encodePng({ width: 256, height: 256, data: new Uint8Array(256 * 256 * 4), channels: 4 });
    assert.ok(showsOnlyThumbnail(rarityImageBytes(empty, "common"), empty, "common"));
    assert.ok(!showsOnlyThumbnail(rarityImageBytes(empty, "unique"), empty, "common"));
  });

  it("refuses a drawing a few pixels wide, a faint one over the whole image, an unknown rarity and an unreadable image", () => {
    const image = rarityImageBytes(thumbnail, "common");
    const faint = encodePng({ width: 256, height: 256, data: new Uint8Array(256 * 256 * 4).map((_, i) => (i % 4 === 3 ? 255 : [200, 60, 90][i % 4] + ((i >> 2) % 2 ? 10 : -10))), channels: 4 });
    assert.ok(!showsOnlyThumbnail(rarityImageBytes(thumbnail, "common", 6), thumbnail, "common"));
    assert.ok(!showsOnlyThumbnail(faint, thumbnail, "common"));
    assert.ok(!showsOnlyThumbnail(image, thumbnail, "imaginary"));
    assert.ok(!showsOnlyThumbnail(bytes, thumbnail, "common"));
  });
});
