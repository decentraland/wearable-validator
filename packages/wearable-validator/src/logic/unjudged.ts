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

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Whether a model file holds any mesh, in a scene or not; unreadable counts as one. */
function drawsGeometry(bytes: Uint8Array | undefined): boolean {
  try {
    const { meshes } = readModelJson(bytes!);
    return meshes !== undefined && !(Array.isArray(meshes) && meshes.length === 0);
  } catch {
    return true;
  }
}

/**
 * One reason per unjudged part of an item that passed; none when everything it holds was judged, except its texts and
 * what its pictures depict, which take a model to judge. `content` is the hash of each file, already checked against
 * its bytes (content-integrity); `findings` are the run's, visual checks included.
 */
export function unjudgedParts(input: { files: Map<string, Uint8Array>; metadata: unknown; content: { file: string; hash: string }[] }, findings: Pick<Finding, "check">[]): string[] {
  const { files, content } = input;
  const metadata = record(input.metadata);
  const emote = "emoteDataADR74" in metadata;
  const data = record(emote ? metadata.emoteDataADR74 : metadata.data);
  const representations = list(data.representations).map(record);
  const reasons: string[] = [];

  const unknown = (value: Record<string, unknown>, known: string[], where: string): void => {
    for (const key of Object.keys(value)) if (!known.includes(key)) reasons.push(`no check reads the metadata field ${where}${key}`);
  };
  const social = emote ? SOCIAL_FIELDS.filter((key) => key in data) : [];
  if (social.length > 0) reasons.push("social emote: its outcomes and second avatar are not rendered");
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
    if (CODE.test(file)) reasons.push(`smart wearable: "${file}" is code, which a curator reviews`);
    else if (!judgedHashes.has(hash)) reasons.push(SOUND.test(file) ? `no check listens to "${file}"` : `no check reads "${file}"`);
  }

  // a prop can be shown for an instant anywhere in the clip, and no set of stills rules that out
  if (emote && representations.some(({ mainFile }) => drawsGeometry(files.get(String(mainFile))))) reasons.push("the emote draws its own geometry, or its model could not be read: a curator reviews every emote with a prop");

  const thumbnail = files.get(thumbnailPath);
  const image = files.get(imagePath);
  if (!thumbnail) reasons.push(`the thumbnail "${thumbnailPath}" is missing`);
  if (!image) reasons.push(`the rarity image "${imagePath}" is missing`);
  if (thumbnail && isAnimatedPng(thumbnail)) reasons.push("the thumbnail is animated and only its still image was judged");
  if (image && isAnimatedPng(image)) reasons.push("the rarity image is animated and only its still image was judged");
  for (const [name, bytes] of [["thumbnail", thumbnail], ["rarity image", image]] as const) {
    const chunks = bytes && !isAnimatedPng(bytes) ? unjudgedChunks(bytes) : [];
    if (chunks.length > 0) reasons.push(`the ${name} holds ${chunks.join(", ")}, which can change how a browser shows it`);
    if (bytes && !fitsModel(bytes)) reasons.push(`the ${name} is larger than the ${manifest.signing.maxImageEdge} pixels the model reads in full`);
  }
  if (thumbnail && image && !showsOnlyThumbnail(image, thumbnail, String(metadata.rarity))) reasons.push(`the rarity image "${imagePath}" is not the thumbnail over its rarity's background`);

  // both only warn, so the item still passes
  if (findings.some(({ check }) => check === "thumbnail-honesty")) reasons.push("the thumbnail may not show the item (thumbnail-honesty)");
  if (findings.some(({ check }) => check === "qr-code")) reasons.push("an image was not scanned for QR codes (qr-code)");
  return reasons;
}
