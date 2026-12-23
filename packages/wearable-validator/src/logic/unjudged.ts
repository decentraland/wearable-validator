/**
 * What an item's content hash covers and no check judges, for a caller that acts on a pass with no human. A pass only
 * says the checks found nothing wrong in what they looked at. Not a check: it adds no finding and changes no verdict.
 */
import type { Finding } from "../types.js";
import { manifest } from "../manifest/index.js";
import { readModelJson } from "./gltf.js";
import { fitsModel } from "./images.js";
import { isAnimatedPng, unjudgedChunks } from "./png.js";
import { showsOnlyThumbnail } from "./rarity-image.js";

// the fields the checks read or the schema bounds; one the schema lets through unknown is judged by nobody
const JUDGED_FIELDS = {
  metadata: ["id", "name", "description", "collectionAddress", "rarity", "i18n", "data", "emoteDataADR74", "image", "thumbnail", "metrics"],
  wearable: ["replaces", "hides", "removesDefaultHiding", "tags", "category", "representations", "blockVrmExport", "outlineCompatible", "springBones"],
  emote: ["category", "representations", "tags", "loop"],
  representation: ["bodyShapes", "mainFile", "contents", "overrideHides", "overrideReplaces"],
  translation: ["code", "text"],
  metrics: ["triangles", "materials", "textures", "meshes", "bodies", "entities"]
};
const SOCIAL_FIELDS = ["startAnimation", "outcomes", "randomizeOutcomes"];
const CODE = /\.[cm]?js$|(^|\/)scene\.json$/i;
const SOUND = /\.(mp3|ogg)$/i;

export type CuratorReasonCode =
  | "smart-wearable"
  | "emote-sound"
  | "social-emote"
  | "extra-file"
  | "thumbnail-format"
  | "item-image"
  | "thumbnail-honesty"
  | "qr-code";

/** What a creator may be told of why a person has to look: a code for the site to put into words, and the file it is about. */
export interface CuratorReason {
  code: CuratorReasonCode;
  file?: string;
}

export interface UnjudgedPart {
  /** In words, for a curator. */
  reason: string;
  /** Absent where the creator could do nothing with it. */
  creator?: CuratorReason;
}

const BODY_SHAPE_FOLDER = /^(male|female)\//i;

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function isReadableModel(bytes: Uint8Array | undefined): boolean {
  try {
    return bytes !== undefined && readModelJson(bytes) !== undefined;
  } catch {
    return false;
  }
}

/**
 * One entry per unjudged part of an item that passed; none when everything it holds was judged, except its texts and
 * what its pictures depict, which take a model to judge. `content` is the hash of each file, already checked against
 * its bytes (content-integrity); `findings` are the run's, visual checks included.
 */
export function unjudgedParts(input: { files: Map<string, Uint8Array>; metadata: unknown; content: { file: string; hash: string }[] }, findings: Pick<Finding, "check">[]): UnjudgedPart[] {
  const { files, content } = input;
  const metadata = record(input.metadata);
  const emote = "emoteDataADR74" in metadata;
  const data = record(emote ? metadata.emoteDataADR74 : metadata.data);
  const representations = list(data.representations).map(record);
  const parts: UnjudgedPart[] = [];
  const add = (reason: string, creator?: CuratorReason): void => {
    parts.push({ reason, ...(creator && { creator }) });
  };

  const unknown = (value: Record<string, unknown>, known: string[], where: string): void => {
    for (const key of Object.keys(value)) if (!known.includes(key)) add(`no check reads the metadata field ${where}${key}`);
  };
  const social = emote ? SOCIAL_FIELDS.filter((key) => key in data) : [];
  if (social.length > 0) add("social emote: its outcomes and second avatar are not rendered", { code: "social-emote" });
  unknown(metadata, JUDGED_FIELDS.metadata, "");
  unknown(data, emote ? [...JUDGED_FIELDS.emote, ...social] : JUDGED_FIELDS.wearable, emote ? "emoteDataADR74." : "data.");
  for (const representation of representations) unknown(representation, JUDGED_FIELDS.representation, "representations.");
  for (const translation of list(metadata.i18n)) unknown(record(translation), JUDGED_FIELDS.translation, "i18n.");
  unknown(record(metadata.metrics), JUDGED_FIELDS.metrics, "metrics.");

  const thumbnailPath = String(metadata.thumbnail);
  const imagePath = String(metadata.image);
  // by hash: the Builder keeps a copy of each file per body shape, and a copy of a judged file is judged
  const judged = new Set([thumbnailPath, imagePath, ...representations.map(({ mainFile }) => mainFile)]);
  const judgedHashes = new Set(content.filter(({ file }) => judged.has(file)).map(({ hash }) => hash));
  for (const { file, hash } of content) {
    if (CODE.test(file)) add(`smart wearable: "${file}" is code, which a curator reviews`, { code: "smart-wearable" });
    else if (!judgedHashes.has(hash)) {
      const sound = SOUND.test(file);
      // only an emote plays one: in a wearable it is a file too many
      add(sound ? `no check listens to "${file}"` : `no check reads "${file}"`, sound && emote ? { code: "emote-sound" } : { code: "extra-file", file: file.replace(BODY_SHAPE_FOLDER, "") });
    }
  }

  for (const file of new Set(representations.map(({ mainFile }) => String(mainFile)))) if (!isReadableModel(files.get(file))) add(`the model "${file}" could not be read`);

  const thumbnail = files.get(thumbnailPath);
  const image = files.get(imagePath);
  if (!thumbnail) add(`the thumbnail "${thumbnailPath}" is missing`);
  if (!image) add(`the rarity image "${imagePath}" is missing`, { code: "item-image" });
  if (thumbnail && isAnimatedPng(thumbnail)) add("the thumbnail is animated and only its still image was judged", { code: "thumbnail-format" });
  if (image && isAnimatedPng(image)) add("the rarity image is animated and only its still image was judged", { code: "item-image" });
  for (const [name, bytes, code] of [["thumbnail", thumbnail, "thumbnail-format"], ["rarity image", image, "item-image"]] as const) {
    const chunks = bytes && !isAnimatedPng(bytes) ? unjudgedChunks(bytes) : [];
    if (chunks.length > 0) add(`the ${name} holds ${chunks.join(", ")}, which can change how a browser shows it`, { code });
    if (bytes && !fitsModel(bytes)) add(`the ${name} is larger than the ${manifest.signing.maxImageEdge} pixels the model reads in full`, bytes === image ? { code } : undefined);
  }
  if (thumbnail && image && !showsOnlyThumbnail(image, thumbnail, String(metadata.rarity))) add(`the rarity image "${imagePath}" is not the thumbnail over its rarity's background`, { code: "item-image" });

  // both only warn, so the item still passes
  if (findings.some(({ check }) => check === "thumbnail-honesty")) add("the thumbnail may not show the item (thumbnail-honesty)", { code: "thumbnail-honesty" });
  if (findings.some(({ check }) => check === "qr-code")) add("an image was not scanned for QR codes (qr-code)", { code: "qr-code" });
  return parts;
}

/** What to tell the creator, each thing once. A curator reviews all of a smart wearable, so its other files are not told apart. */
export function curatorReasons(parts: UnjudgedPart[]): CuratorReason[] {
  const told = new Map(parts.flatMap(({ creator }) => (creator ? [[JSON.stringify([creator.code, creator.file]), creator] as const] : [])));
  const reasons = [...told.values()];
  return reasons.some(({ code }) => code === "smart-wearable") ? reasons.filter(({ code }) => code !== "extra-file") : reasons;
}
