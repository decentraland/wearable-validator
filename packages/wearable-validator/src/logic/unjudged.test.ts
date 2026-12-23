import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { decode as decodePng, encode as encodePng } from "fast-png";
import { manifest } from "../manifest/index.js";
import { curatorReasons, unjudgedParts } from "./unjudged.js";
import { showsOnlyThumbnail } from "./rarity-image.js";
import { syntheticEntity, type SyntheticEntity } from "#test/helpers/entity.js";
import { pngChunk } from "#test/helpers/hostile-inputs.js";
import { animatedPngBytes, pngBytes, rarityImageBytes, syntheticZip } from "#test/helpers/synthetic.js";

const URN = `urn:decentraland:matic:collections-v2:0x${"ab".repeat(20)}:0`;
const bytes = new TextEncoder().encode("anything");

let wearable: SyntheticEntity;
let emote: SyntheticEntity;
before(async () => {
  wearable = await syntheticEntity(await syntheticZip(), URN);
  emote = await syntheticEntity(await syntheticZip({ kind: "emote" }), URN);
});

const withFile = (entity: SyntheticEntity, file: string, content = bytes, hash = `hash-of-${file}`): SyntheticEntity => ({
  ...entity,
  files: new Map(entity.files).set(file, content),
  content: [...entity.content.filter((entry) => entry.file !== file), { file, hash }]
});
const withData = (entity: SyntheticEntity, field: "data" | "emoteDataADR74", extra: object): SyntheticEntity => ({ ...entity, metadata: { ...entity.metadata, [field]: { ...(entity.metadata[field] as object), ...extra } } });

/** The reasons a curator reads. */
const reasonsOf = (...args: Parameters<typeof unjudgedParts>): string[] => unjudgedParts(...args).map(({ reason }) => reason);
/** What the creator is told. */
const toldOf = (...args: Parameters<typeof unjudgedParts>) => curatorReasons(unjudgedParts(...args));

describe("unjudgedParts", () => {
  it("finds nothing in an ordinary wearable or emote", () => {
    assert.deepEqual(reasonsOf(wearable, []), []);
    assert.deepEqual(reasonsOf(emote, [{ check: "duration" }]), []);
  });

  it("names a file no check reads, declared by a representation or not", () => {
    const declared = withData(withFile(wearable, "extra.glb"), "data", {
      representations: [{ ...((wearable.metadata.data as { representations: object[] }).representations[0]), contents: ["model.glb", "extra.glb"] }]
    });
    for (const entity of [withFile(wearable, "extra.glb"), declared]) assert.deepEqual(reasonsOf(entity, []), ['no check reads "extra.glb"']);
  });

  it("takes a copy of a judged file as judged", () => {
    const { hash } = wearable.content.find(({ file }) => file === "model.glb")!;
    assert.deepEqual(reasonsOf(withFile(wearable, "female/model.glb", wearable.files.get("model.glb"), hash), []), []);
  });

  it("names a sound, which is measured but never listened to", () => {
    assert.deepEqual(reasonsOf(withFile(emote, "male/song.mp3"), []), ['no check listens to "male/song.mp3"']);
  });

  it("names code even when it is a copy of a judged file", () => {
    const { hash } = wearable.content.find(({ file }) => file === "model.glb")!;
    for (const file of ["bin/game.js", "male/bin/index.JS", "male/scene.json"]) assert.match(reasonsOf(withFile(wearable, file, bytes, hash), []).join(), /smart wearable/);
  });

  it("names a model that cannot be read", () => {
    for (const entity of [wearable, emote]) assert.deepEqual(reasonsOf({ ...entity, files: new Map(entity.files).set("model.glb", bytes) }, []), ['the model "model.glb" could not be read']);
  });

  it("names a social emote once, by any of its fields", () => {
    for (const extra of [{ outcomes: [] }, { startAnimation: {} }, { randomizeOutcomes: true }]) {
      assert.deepEqual(reasonsOf(withData(emote, "emoteDataADR74", extra), []), ["social emote: its outcomes and second avatar are not rendered"]);
    }
  });

  it("names metadata the schema lets through and no check reads, at any level", () => {
    const i18n = { ...wearable, metadata: { ...wearable.metadata, i18n: [{ code: "en", text: "Hat", note: "x" }] } };
    assert.deepEqual(reasonsOf({ ...wearable, metadata: { ...wearable.metadata, menuBarIcon: "x.png" } }, []), ["no check reads the metadata field menuBarIcon"]);
    assert.deepEqual(reasonsOf(withData(wearable, "data", { requiredPermissions: ["USE_WEB3_API"] }), []), ["no check reads the metadata field data.requiredPermissions"]);
    assert.deepEqual(reasonsOf(i18n, []), ["no check reads the metadata field i18n.note"]);
  });

  it("names a rarity image that is missing, animated or not the thumbnail's", () => {
    const image = wearable.files.get("image.png")!;
    const missing = { ...wearable, files: new Map([...wearable.files].filter(([file]) => file !== "image.png")) };
    assert.match(reasonsOf(missing, []).join(), /"image.png" is missing/);
    assert.deepEqual(reasonsOf(withFile(wearable, "image.png", animatedPngBytes(image)), []), ["the rarity image is animated and only its still image was judged"]);
    assert.deepEqual(reasonsOf(withFile(wearable, "image.png", rarityImageBytes(wearable.files.get("thumbnail.png")!, "common", 32)), []), ['the rarity image "image.png" is not the thumbnail over its rarity\'s background']);
  });

  it("names a chunk that can repaint the thumbnail or the rarity image in a browser, and lets harmless ones through", () => {
    const withChunk = (file: string, type: string) => {
      const png = wearable.files.get(file)!;
      const files = new Map(wearable.files).set(file, Buffer.concat([png.subarray(0, 33), pngChunk(type, new Uint8Array(4)), png.subarray(33)]));
      return reasonsOf({ ...wearable, files }, []);
    };
    for (const type of ["iCCP", "gAMA", "cHRM", "cICP", "tEXt", "eXIf"]) {
      assert.deepEqual(withChunk("image.png", type), [`the rarity image holds ${type}, which can change how a browser shows it`]);
      assert.deepEqual(withChunk("thumbnail.png", type), [`the thumbnail holds ${type}, which can change how a browser shows it`]);
    }
    for (const type of ["sRGB", "bKGD", "pHYs"]) assert.deepEqual(withChunk("image.png", type), []);
  });

  it("names a thumbnail the model would not read in full", () => {
    const large = pngBytes(manifest.signing.maxImageEdge + 1, 8);
    assert.match(reasonsOf({ ...wearable, files: new Map(wearable.files).set("thumbnail.png", large) }, []).join(), /the thumbnail is larger than the 1024 pixels/);
  });

  it("names an animated thumbnail", () => {
    const { files } = withFile(wearable, "thumbnail.png", animatedPngBytes(wearable.files.get("thumbnail.png")!));
    assert.deepEqual(reasonsOf({ ...wearable, files }, []), ["the thumbnail is animated and only its still image was judged"]);
  });

  it("names what a check warned it could not vouch for, though the item passes", () => {
    assert.match(reasonsOf(wearable, [{ check: "thumbnail-honesty" }]).join(), /may not show the item/);
    assert.match(reasonsOf(wearable, [{ check: "qr-code" }]).join(), /not scanned for QR codes/);
  });
});

describe("curatorReasons", () => {
  const onBothShapes = (entity: SyntheticEntity, file: string) => withFile(withFile(entity, `male/${file}`), `female/${file}`);

  it("tells an emote's sound and an extra file once, however many body shapes hold a copy", () => {
    assert.deepEqual(toldOf(onBothShapes(emote, "song.mp3"), []), [{ code: "emote-sound" }]);
    assert.deepEqual(toldOf(onBothShapes(wearable, "notes.txt"), []), [{ code: "extra-file", file: "notes.txt" }]);
  });

  it("takes a sound in a wearable that is not smart as an extra file", () => {
    assert.deepEqual(toldOf(withFile(wearable, "male/song.mp3"), []), [{ code: "extra-file", file: "song.mp3" }]);
  });

  it("tells a smart wearable as one thing, not its files, and keeps what is about its pictures", () => {
    const smart = ["scene.json", "bin/index.js", "sounds/a.mp3", "images/ui.png"].reduce(onBothShapes, wearable);
    assert.deepEqual(toldOf(smart, [{ check: "thumbnail-honesty" }]), [{ code: "smart-wearable" }, { code: "thumbnail-honesty" }]);
  });

  it("tells a social emote, the pictures the Builder can draw again and the checks' warnings", () => {
    assert.deepEqual(toldOf(withData(emote, "emoteDataADR74", { outcomes: [] }), []), [{ code: "social-emote" }]);
    assert.deepEqual(toldOf({ ...wearable, files: new Map(wearable.files).set("thumbnail.png", animatedPngBytes(wearable.files.get("thumbnail.png")!)) }, []), [{ code: "thumbnail-format" }]);
    assert.deepEqual(toldOf(withFile(wearable, "image.png", animatedPngBytes(wearable.files.get("image.png")!)), []), [{ code: "item-image" }]);
    assert.deepEqual(toldOf(wearable, [{ check: "qr-code" }]), [{ code: "qr-code" }]);
  });

  it("keeps to itself what the creator can do nothing with", () => {
    assert.deepEqual(toldOf({ ...wearable, metadata: { ...wearable.metadata, menuBarIcon: "x.png" } }, []), []);
    assert.deepEqual(toldOf({ ...wearable, files: new Map(wearable.files).set("model.glb", bytes) }, []), []);
    assert.deepEqual(toldOf({ ...wearable, files: new Map(wearable.files).set("thumbnail.png", pngBytes(manifest.signing.maxImageEdge + 1, 8)) }, []).map(({ code }) => code), ["item-image"]);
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
