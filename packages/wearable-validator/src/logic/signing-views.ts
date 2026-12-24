/**
 * What a listing review has to see before a verdict is signed and the recipe does not draw: the sides and moments the
 * checks never look at, and the pictures in the model's textures. Not a check: it adds no finding and changes no verdict.
 */
import { ExtensionProperty, type Texture } from "@gltf-transform/core";
import { loadInput } from "../loader.js";
import { manifest } from "../manifest/index.js";
import type { CaptureRecord, CaptureRequest, CheckContext, Input, ParsedModel, Renderer, ReviewImage } from "../types.js";
import { captureRequest, digest, inputDigest, resolveCaptures } from "./captures.js";
import { clipSeconds, propWindows, random, randomMoments } from "./clip-moments.js";
import { fitsModel, isJpegBytes } from "./images.js";
import { boundedPng } from "./png.js";

/** What one listing review call takes besides the thumbnail and the rarity image, which every call shows. */
export const SIGNING_IMAGES_PER_CALL = manifest.ai.maxImages - 2;

export interface SigningViews {
  /** The recipe's views of each distinct model, without the motion pass, then the ones drawn for the signature. */
  captures: CaptureRecord[];
  textures: ReviewImage[];
}

/** `drawn`: the captures the checks used. A string is why the item cannot be shown whole, so must not be signed. */
export async function signingViews(input: Input, renderer: Renderer, drawn: CaptureRecord[], signal?: AbortSignal): Promise<SigningViews | string> {
  const { ctx } = await loadInput(input, {});
  if (!ctx?.models.length) return "the model could not be read";
  ctx.services = { renderer };
  ctx.signal = signal;
  const models = await distinctModels(ctx);
  const textures = await modelTextures(models);
  if (typeof textures === "string") return textures;
  const shapes = models.map(({ bodyShapes }) => bodyShapes[0]);
  // in green skin the motion pass only shows the same item again
  const seen = drawn.filter(({ request }) => !request.skin && !request.hair && shapes.includes(request.bodyShape));
  const { maxReviewCalls } = manifest.signing;
  const room = SIGNING_IMAGES_PER_CALL * maxReviewCalls - seen.length - textures.length;
  const requests = ctx.itemType === "emote" ? await emoteRequests(ctx, models, renderer.buildId, room) : await wearableRequests(ctx, models, renderer.buildId);
  if (typeof requests === "string") return requests;
  if (requests.length > room) return `the item takes ${seen.length + textures.length + requests.length} images to see whole, more than fit in ${maxReviewCalls} model calls`;
  const extra = await resolveCaptures(ctx, requests);
  return typeof extra === "string" ? extra : { captures: [...seen, ...extra], textures };
}

/** The Builder keeps a copy of the same model per body shape, and one copy shows everything. */
async function distinctModels(ctx: CheckContext): Promise<ParsedModel[]> {
  const byDigest = new Map<string, ParsedModel>();
  for (const model of ctx.models) {
    const key = await digest(model.bytes);
    if (!byDigest.has(key)) byDigest.set(key, model);
  }
  return [...byDigest.values()];
}

async function baseRequest(ctx: CheckContext, build: string) {
  const { recipeVersion, imageSizePx } = ctx.manifest.rendering;
  return { inputDigest: await inputDigest(ctx), rendererBuild: build, recipeVersion, size: imageSizePx };
}

async function wearableRequests(ctx: CheckContext, models: ParsedModel[], build: string): Promise<CaptureRequest[]> {
  const base = await baseRequest(ctx, build);
  const { wearableAzimuthDegrees: azimuthDegrees, elevationDegrees } = manifest.signing;
  // the render server tilts the item alone only
  const views = [
    { view: "avatar", azimuthDegrees },
    { view: "wearable", azimuthDegrees },
    { view: "wearable", azimuthDegrees: 0, elevationDegrees },
    { view: "wearable", azimuthDegrees: 0, elevationDegrees: -elevationDegrees }
  ] as const;
  return Promise.all(models.flatMap(({ bodyShapes, mainFile }) => views.map((view) => captureRequest(ctx, { ...base, bodyShape: bodyShapes[0], mainFile, ...view }))));
}

/** `room`: how many images still fit in the review. */
async function emoteRequests(ctx: CheckContext, models: ParsedModel[], build: string, room: number): Promise<CaptureRequest[] | string> {
  const { maxMoments } = manifest.signing;
  const base = await baseRequest(ctx, build);
  const requests: CaptureRequest[] = [];
  for (const { doc, bodyShapes, mainFile } of models) {
    const seconds = clipSeconds(doc);
    if (typeof seconds === "string") return seconds;
    const windows = propWindows(doc, seconds);
    if (typeof windows === "string") return windows;
    let moments = randomMoments(seconds, [...windows.shown, ...windows.moved]);
    // props that move a lot are common, so their moves never keep an emote from being signed
    if (moments.length > Math.min(maxMoments, room / 2 / models.length)) moments = randomMoments(seconds, windows.shown);
    if (moments.length > maxMoments) return `the emote takes ${moments.length} moments to see whole, over the ${maxMoments} that are rendered`;
    // two opposite sides, from an angle as unpredictable as the moments
    const side = Math.floor(random() * 180);
    for (const timeFraction of moments)
      for (const azimuthDegrees of [side, side + 180]) requests.push(await captureRequest(ctx, { ...base, bodyShape: bodyShapes[0], mainFile, view: "avatar", azimuthDegrees, timeFraction }));
  }
  return requests;
}

/** The distinct colour textures of the models, without the colour profiles and metadata that the renderer ignores. */
async function modelTextures(models: ParsedModel[]): Promise<ReviewImage[] | string> {
  const byDigest = new Map<string, ReviewImage>();
  for (const { doc } of models) {
    const materials = doc.getRoot().listMaterials();
    const colour = new Set(materials.flatMap((material) => [material.getBaseColorTexture(), material.getEmissiveTexture()]));
    const shading = new Set(materials.flatMap((material) => [material.getNormalTexture(), material.getMetallicRoughnessTexture(), material.getOcclusionTexture()]));
    // one that a material extension uses may be a colour too, even if another material shades with it
    const extended = (texture: Texture) => texture.listParents().some((parent) => parent instanceof ExtensionProperty);
    for (const texture of doc.getRoot().listTextures().filter((used) => colour.has(used) || !shading.has(used) || extended(used))) {
      const bytes = texture.getImage();
      const jpeg = bytes && isJpegBytes(bytes);
      const plain = jpeg ? jpegWithoutMetadata(bytes) : bytes && boundedPng(bytes, manifest.images.maxDecodePixels);
      if (!plain) return `the texture "${texture.getName() || texture.getURI() || "unnamed"}" could not be read as PNG or JPEG`;
      if (!fitsModel(plain)) return `the texture "${texture.getName() || texture.getURI() || "unnamed"}" is larger than the ${manifest.signing.maxImageEdge} pixels the model reads in full`;
      const key = await digest(plain);
      if (!byDigest.has(key)) byDigest.set(key, { id: `texture-${byDigest.size + 1}`, label: "A texture of the model, laid out flat.", bytes: plain, mimeType: jpeg ? "image/jpeg" : "image/png" });
    }
  }
  return [...byDigest.values()];
}

/** Drops APP1 to APP13, APP15 and comments: profiles, EXIF rotation and text. APP0 and APP14 say how the pixels are coded. */
function jpegWithoutMetadata(bytes: Uint8Array): Uint8Array | undefined {
  const kept = [bytes.subarray(0, 2)];
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset++;
      continue;
    }
    const end = offset + 2 + (bytes[offset + 2] << 8) + bytes[offset + 3];
    if (marker === 0xda) {
      const parts = [...kept, bytes.subarray(offset)];
      const plain = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
      parts.reduce((at, part) => (plain.set(part, at), at + part.length), 0);
      return plain;
    }
    if (!(marker === 0xfe || (marker > 0xe0 && marker <= 0xef && marker !== 0xee))) kept.push(bytes.subarray(offset, end));
    offset = end;
  }
  return undefined;
}
