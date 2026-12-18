/**
 * The Builder's validation request as it arrives from the work queue, checked before anything acts on it: one job per
 * collection, every item carrying its entity metadata and the hash of each file.
 */
import { assertItemPath, manifest } from "@dcl-regenesislabs/wearable-validator";

export const REVIEW_EVENT = { type: "builder", subType: "collection-validation-requested" } as const;

export interface ReviewItem {
  itemId: string;
  /** The Builder's hash of the item's content: its result is posted against it, so a stale answer is recognisable. */
  contentHash: string;
  itemType: "wearable" | "emote";
  /** The entity metadata the Builder would deploy for the item (the @dcl/schemas shape). */
  metadata: Record<string, unknown>;
  /** File path in the item → the hash it is stored under in the Builder's storage. */
  contents: Record<string, string>;
}

/** The collection's review thread in the curators' channel, where the Builder wants this validation posted. */
export interface SlackThread {
  /** Slack's channel id (C…, or G… for a private channel). */
  channel: string;
  /** The ts of the thread's root message. */
  threadTs: string;
}

export interface ValidationRequest {
  /** New for every attempt: the result carries it back so the Builder matches it to the attempt it sent. */
  validationId: string;
  collectionId: string;
  /** The name buyers see: judged and signed with the items. Absent from a Builder that does not send it yet. */
  collectionName?: string;
  items: ReviewItem[];
  slack?: SlackThread;
}

/** What a message says about itself before it is checked, for the log and the curators: only well-formed ids are kept. */
export interface RequestSummary {
  collectionId?: string;
  validationId?: string;
  items?: number;
  slack?: SlackThread;
}

/** A message the job can never act on: deleted, not retried. */
export class InvalidReviewRequest extends Error {}

// Builder ids are UUIDs; stored contents are content-addressed hashes (CIDs)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[A-Za-z0-9]{1,128}$/;
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{8,20}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,8}$/;
export const MAX_ITEMS = 50;
// far above the 32 characters the Builder allows
const MAX_COLLECTION_NAME = 256;
// the rule book's own cap on an item's entries; the download size cap bounds the bytes
const MAX_FILES = manifest.fileSize.maxEntries;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function field(record: Record<string, unknown>, name: string, pattern: RegExp): string {
  const value = record[name];
  if (typeof value !== "string" || !pattern.test(value)) throw new InvalidReviewRequest(`${name} is missing or malformed.`);
  return value;
}

function parseItem(value: unknown): ReviewItem {
  if (!isRecord(value)) throw new InvalidReviewRequest("An item is not an object.");
  const metadata = value.metadata;
  if (!isRecord(metadata)) throw new InvalidReviewRequest("An item has no metadata.");
  const contents = value.contents;
  if (!isRecord(contents) || Object.keys(contents).length === 0) throw new InvalidReviewRequest("An item's contents are missing or empty.");
  if (Object.keys(contents).length > MAX_FILES) throw new InvalidReviewRequest(`An item lists more than ${MAX_FILES} files.`);
  for (const [file, hash] of Object.entries(contents)) {
    try {
      if (file.includes("\\")) throw new Error(`"${file}" uses a backslash: item paths use forward slashes.`);
      assertItemPath(file);
    } catch (error) {
      throw new InvalidReviewRequest(error instanceof Error ? error.message : `"${file}" is not a file inside the item.`);
    }
    if (typeof hash !== "string" || !HASH.test(hash)) throw new InvalidReviewRequest(`The hash of "${file}" is malformed.`);
  }
  return {
    itemId: field(value, "itemId", UUID),
    contentHash: field(value, "contentHash", HASH),
    // an emote's entity metadata carries emoteDataADR74; a wearable's carries data
    itemType: isRecord(metadata.emoteDataADR74) ? "emote" : "wearable",
    metadata,
    contents: contents as Record<string, string>
  };
}

/** Only a well-formed thread is kept: a malformed one never refuses the request, it just goes unthreaded. */
function slackThread(value: unknown): SlackThread | undefined {
  if (!isRecord(value)) return undefined;
  const { channel, threadTs } = value;
  if (typeof channel !== "string" || !SLACK_CHANNEL_ID.test(channel) || typeof threadTs !== "string" || !SLACK_TS.test(threadTs)) return undefined;
  return { channel, threadTs };
}

/** An unusable name never refuses the request: the collection is only not signed. */
const collectionName = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" && value.length <= MAX_COLLECTION_NAME ? value : undefined);

/** Never throws: whatever of the collection, the attempt and the item count the message names. */
export function summarizeRequest(body: string): RequestSummary {
  let event: unknown;
  try {
    event = JSON.parse(body);
    if (isRecord(event) && typeof event.Message === "string") event = JSON.parse(event.Message);
  } catch {
    return {};
  }
  const request = isRecord(event) && isRecord(event.metadata) ? event.metadata : {};
  const id = (value: unknown): string | undefined => (typeof value === "string" && UUID.test(value) ? value : undefined);
  const collectionId = id(request.collectionId);
  const validationId = id(request.validationId);
  const slack = slackThread(request.slack);
  return {
    ...(collectionId ? { collectionId } : {}),
    ...(validationId ? { validationId } : {}),
    ...(Array.isArray(request.items) ? { items: request.items.length } : {}),
    ...(slack ? { slack } : {})
  };
}

/** The body of one queue message: the event itself, or wrapped in the SNS envelope a topic subscription delivers. */
export function parseReviewRequest(body: string): ValidationRequest {
  let event: unknown;
  try {
    event = JSON.parse(body);
    if (isRecord(event) && typeof event.Message === "string") event = JSON.parse(event.Message);
  } catch {
    throw new InvalidReviewRequest("The message is not JSON.");
  }
  if (!isRecord(event) || event.type !== REVIEW_EVENT.type || event.subType !== REVIEW_EVENT.subType) throw new InvalidReviewRequest(`Not a ${REVIEW_EVENT.type}/${REVIEW_EVENT.subType} event.`);
  const request = event.metadata;
  if (!isRecord(request)) throw new InvalidReviewRequest("The event has no metadata.");
  const items = request.items;
  if (!Array.isArray(items) || items.length === 0) throw new InvalidReviewRequest("The request has no items.");
  if (items.length > MAX_ITEMS) throw new InvalidReviewRequest(`The request has more than ${MAX_ITEMS} items.`);
  const slack = slackThread(request.slack);
  const name = collectionName(request.collectionName);
  return { validationId: field(request, "validationId", UUID), collectionId: field(request, "collectionId", UUID), ...(name ? { collectionName: name } : {}), items: items.map(parseItem), ...(slack ? { slack } : {}) };
}
