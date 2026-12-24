/**
 * The curators' view of a validation, since the job keeps nothing after it exits: one message per collection, edited to
 * its verdict at the end, and one thread reply per item as soon as it is validated — every finding, the model's summary,
 * the thumbnail and the worn views. When the request names the collection's review thread, all of it goes there instead
 * of a thread of its own. Slack never decides the job's outcome: every failure only logs.
 */
import type { IConfigComponent, ILoggerComponent } from "@well-known-components/interfaces";
import type { CaptureRecord } from "@dcl-regenesislabs/wearable-validator";
import { itemReport, type ReportCheck, type ReportLine } from "../logic/item-report.js";
import type { CollectionResultBody, ItemResult } from "../logic/review-job.js";
import { SLACK_CHANNEL_ID, type RequestSummary, type ReviewItem, type SlackThread, type ValidationRequest } from "../logic/review-request.js";

const API = "https://slack.com/api";
const TIMEOUT_MS = 15_000;
// Slack's own 429 comes with retry-after in seconds; one wait is honoured, never a long stall
const MAX_RETRY_WAIT_MS = 60_000;
// calls that post nothing when sent twice; posting calls are never repeated, or a slow success would post twice
const REPEATABLE = new Set(["files.getUploadURLExternal", "the file upload", "files.info"]);
// Block Kit limits (api.slack.com/reference/block-kit): a message over them is refused whole
const HEADER_MAX = 150;
const SECTION_MAX = 3000;
const MAX_BLOCKS = 50;
const ALT_TXT_MAX = 1000;
// Slack posts a shared file's message once it has processed the upload, a moment after the call returns: the next item
// waits for it, so each item's message stays in order in the thread
const SHARE_POLL_MS = 1000;
const SHARE_WAIT_MAX_MS = 20_000;
// without files:read the share cannot be looked up: a fixed pause that covers a few images
const SHARE_SETTLE_MS = 5000;
// any other refusal of a reply in the review thread (whatever Slack says about a deleted root) leaves the run a message
// of its own instead. Not these: a message of its own would get the same configuration error, and after a transient
// error the reply may have landed, so posting again could show the run twice
const NO_FALLBACK = new Set([
  "not_in_channel", "channel_not_found", "invalid_auth", "not_authed", "token_expired", "missing_scope",
  "internal_error", "fatal_error", "service_unavailable", "request_timeout"
]);

type Block = Record<string, unknown>;

export interface SlackMessage {
  /** The plain-text fallback notifications show. */
  text: string;
  blocks: Block[];
}

/** The item's size as the catalyst counts it (every file once, thumbnail and rarity image included) and its ceiling. */
export interface ItemSize {
  bytes: number;
  limit: number;
}

export interface ItemNotice {
  item: ReviewItem;
  result: ItemResult;
  thumbnail?: Uint8Array;
  captures: CaptureRecord[];
  size?: ItemSize;
}

/**
 * "2.95 / 3.00 MB": the same total the size check measures, shown on every item so curators and creators read one
 * number. Over the ceiling it rounds up, so a few bytes over reads 3.01, never 3.00 next to a failure.
 */
export function sizeText(size: ItemSize): string {
  const mib = size.bytes / 1048576;
  const shown = size.bytes > size.limit ? Math.ceil(mib * 100) / 100 : Math.round(mib * 100) / 100;
  return `${shown.toFixed(2)} / ${(size.limit / 1048576).toFixed(2)} MB`;
}

/** Where a run was posted: Slack has no nested threads, so in a review thread the items reply to its root, not to the run's message. */
export interface SlackRun {
  /** The ts of the run's own message, edited to the verdict. */
  message: string;
  /** The ts of the thread root the items reply to: the review thread's, or the run's own message. */
  thread: string;
}

export interface ISlackComponent {
  readonly enabled: boolean;
  /** The collection's message, posted when the job takes it. Undefined when it was not posted. */
  collectionStarted(request: ValidationRequest): Promise<SlackRun | undefined>;
  itemValidated(thread: string, notice: ItemNotice): Promise<void>;
  /** Edits the collection's message to its verdict and one line per item. */
  collectionFinished(message: string, request: ValidationRequest, body: CollectionResultBody, ms: number): Promise<void>;
  /** A request the job cannot act on: one message saying the collection is not validated, and why. */
  requestRefused(summary: RequestSummary, reason: string): Promise<void>;
}

export interface SlackComponents {
  config: IConfigComponent;
  logs: ILoggerComponent;
  /** Injectable so tests record the calls; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
}

export const escapeMrkdwn = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Slack links bare URLs and domains on its own: in creator- or model-written text a zero-width space keeps them plain
export const inertMrkdwn = (text: string): string => escapeMrkdwn(text).replace(/:\/\//g, ":​//").replace(/\.(?=[a-z])/gi, ".​");

/** Cuts on code points, so an emoji at the edge is dropped whole rather than left as half a surrogate pair. */
const cut = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let kept = "";
  for (const point of Array.from(text)) {
    if (kept.length + point.length > max - 1) break;
    kept += point;
  }
  return kept + "…";
};

const section = (text: string): Block => ({ type: "section", text: { type: "mrkdwn", text: cut(text, SECTION_MAX) } });

/** Lines packed into as few sections as fit Slack's limit; past `maxBlocks` the rest is counted, not dropped silently. */
function sections(lines: string[], maxBlocks: number): Block[] {
  const blocks: Block[] = [];
  let current = "";
  let shown = 0;
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length <= SECTION_MAX - 20) {
      current = next;
      shown++;
      continue;
    }
    if (current) blocks.push(section(current));
    if (blocks.length >= maxBlocks - 1) break;
    current = cut(line, SECTION_MAX - 20);
    shown++;
  }
  if (current && blocks.length < maxBlocks) blocks.push(section(current));
  if (shown < lines.length) blocks.push(section(`_+${lines.length - shown} more_`));
  return blocks;
}

export const itemName = (item: ReviewItem): string => (typeof item.metadata.name === "string" && item.metadata.name.trim()) || item.itemId;

function itemVerdict(result: ItemResult): string {
  if (result.passed === true) return "✅ Passed";
  if (result.passed === false) return "❌ Failed";
  if (result.unsupported) return "🧑‍⚖️ No verdict: the validator cannot judge this kind of item — a curator decides";
  if (result.error) return "💥 No verdict: see the error";
  return result.final ? "🧑‍⚖️ No verdict: a check left this item to a curator" : "⚠️ No verdict: a check was not answered; sending it again may decide it";
}

function collectionVerdict(body: CollectionResultBody): string {
  if (body.verdict === "passed") return "✅ Passed — every item passed";
  if (body.verdict === "rejected") {
    return body.items.some((item) => item.passed === null)
      ? "❌ Rejected — one or more items failed; a curator still decides the ones that cannot be judged automatically"
      : "❌ Rejected — one or more items failed";
  }
  if (body.retryable === false) return "🧑‍⚖️ Needs a curator — some items cannot be judged automatically";
  return "⚠️ Error — some items have no verdict; sending it again may decide them";
}

/** Checks counted as a curator acts on them: the ones that fail the item, then the ones worth a look. */
const counts = (item: ReviewItem, result: ItemResult): string => {
  const { toFix, toCheck } = itemReport(item, result);
  const parts = [toFix ? `${toFix} to fix` : "", toCheck ? `${toCheck} to check` : ""].filter(Boolean);
  return parts.join(", ") || "nothing to fix";
};

/** The collection's message: in progress while the job works, then the verdict and one line per item. */
export function collectionMessage(request: ValidationRequest, finished?: { body: CollectionResultBody; ms: number }): SlackMessage {
  const title = `Collection ${request.collectionId}`;
  const blocks: Block[] = [{ type: "header", text: { type: "plain_text", text: cut(title, HEADER_MAX) } }];
  const context = [`validation ${request.validationId}`, `${request.items.length} item${request.items.length === 1 ? "" : "s"}`];
  if (!finished) {
    blocks.push(section(`*Verdict* ⏳ Validating ${request.items.length} item${request.items.length === 1 ? "" : "s"} — each item's result arrives in this thread`));
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: cut(context.join(" · "), SECTION_MAX) }] });
    return { text: `${title} — validating`, blocks };
  }
  const { body, ms } = finished;
  const items = new Map(request.items.map((item) => [item.itemId, item]));
  const waiting = body.attestation ? undefined : body.items.find((result) => result.needsCurator);
  const named = (result: ItemResult): string => {
    const item = items.get(result.itemId);
    return item ? itemName(item) : result.itemId;
  };
  const verdict = collectionVerdict(body);
  // the reason may quote the model or the creator's texts
  const why = waiting ? ` · a curator approves it: *${inertMrkdwn(named(waiting))}*: ${inertMrkdwn(waiting.needsCurator!.reason)}` : "";
  blocks.push(section(`*Verdict* ${verdict}${why}`));
  const lines = body.items.map((result) => {
    const item = items.get(result.itemId);
    return `• *${inertMrkdwn(named(result))}* — ${itemVerdict(result)}${item ? ` · ${counts(item, result)}` : ""}`;
  });
  blocks.push(...sections(lines, MAX_BLOCKS - 4));
  context.push(`rules v${body.rulesVersion}`, `${Math.round(ms / 1000)} s`);
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: cut(context.join(" · "), SECTION_MAX) }] });
  return { text: `${title} — ${verdict}`, blocks };
}

/** A request the job cannot act on, said in the channel so no collection goes unreviewed without anyone knowing. */
export function refusedMessage(summary: RequestSummary, reason: string): SlackMessage {
  const title = `Collection ${summary.collectionId ?? "(unknown)"}`;
  const context = [
    ...(summary.validationId ? [`validation ${summary.validationId}`] : []),
    ...(summary.items !== undefined ? [`${summary.items} item${summary.items === 1 ? "" : "s"}`] : [])
  ];
  const blocks: Block[] = [
    { type: "header", text: { type: "plain_text", text: cut(title, HEADER_MAX) } },
    section(cut(`*Verdict* 🚫 Not validated — ${inertMrkdwn(reason)} A curator reviews it by hand.`, SECTION_MAX))
  ];
  if (context.length > 0) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: context.join(" · ") }] });
  return { text: `${title} — not validated: ${reason}`, blocks };
}

const MARK = { error: "❌", warning: "⚠️", passed: "✅" } as const;

/** One check: its title, a line per problem (the file named once, as "the model"), and what they share said once. */
function checkLines(entry: ReportCheck): string {
  const bullet = (line: ReportLine): string => {
    const mark = line.severity !== entry.severity ? `${MARK[line.severity]} ` : "";
    return `• ${mark}${inertMrkdwn(line.text)}${line.only ? ` _(${escapeMrkdwn(line.only)} only)_` : ""}`;
  };
  // the note belongs to the lines of the check's own severity, so it sits right under them
  const own = entry.lines.filter((line) => line.severity === entry.severity).map(bullet);
  const other = entry.lines.filter((line) => line.severity !== entry.severity).map(bullet);
  const note = entry.note ? [`↳ _${inertMrkdwn(entry.note)}_`] : [];
  return [`${MARK[entry.severity]} *${escapeMrkdwn(entry.title)}* · ${escapeMrkdwn(entry.rule)}`, ...own, ...note, ...other].join("\n");
}

/** One item's reply: its verdict, what to fix, what to look at, then the model's review in one line. */
export function itemMessage(item: ReviewItem, result: ItemResult, size?: ItemSize): SlackMessage {
  const name = itemName(item);
  const report = itemReport(item, result);
  const blocks: Block[] = [{ type: "header", text: { type: "plain_text", text: cut(name, HEADER_MAX) } }];
  const weight = size ? ` · 📦 ${sizeText(size)}` : "";
  blocks.push(section(`*${itemVerdict(result)}* · ${counts(item, result)}${weight}${result.error ? `\n${inertMrkdwn(result.error)}` : ""}`));
  for (const [title, severity] of [["To fix", "error"], ["Worth a look", "warning"]] as const) {
    const entries = report.checks.filter((entry) => entry.severity === severity);
    if (entries.length === 0) continue;
    blocks.push({ type: "divider" });
    blocks.push(section(`*${title}*`));
    blocks.push(...sections(entries.map(checkLines), MAX_BLOCKS - blocks.length - 3));
  }
  if (report.codeSummary) {
    blocks.push({ type: "divider" });
    blocks.push(section(cut(`*What the code does* ${inertMrkdwn(report.codeSummary)}`, SECTION_MAX)));
  }
  if (report.modelReview.length > 0) {
    blocks.push({ type: "divider" });
    blocks.push(section(`*Model review* ${report.modelReview.map((review) => `${MARK[review.outcome]} ${escapeMrkdwn(review.title)}`).join(" · ")}`));
  }
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: cut(`item ${item.itemId} · content ${item.contentHash}`, SECTION_MAX) }] });
  return { text: `${name} — ${itemVerdict(result)} · ${counts(item, result)}${size ? ` · ${sizeText(size)}` : ""}`, blocks };
}

/** A message's blocks as one mrkdwn comment, so an upload carries the text above its pictures in a single message. */
export function asComment(message: SlackMessage): string {
  const parts = message.blocks.map((block) => {
    const text = (block.text as { text?: string } | undefined)?.text ?? (block.elements as { text?: string }[] | undefined)?.[0]?.text ?? "";
    if (block.type === "header") return `*${text}*`;
    if (block.type === "context") return `_${text}_`;
    return block.type === "divider" ? "" : text;
  });
  return parts.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** One worn front view per body shape: the plain pose for a wearable, the middle of the clip for an emote; never a green-skin stress frame. */
export function frontViews(captures: CaptureRecord[]): CaptureRecord[] {
  const front = captures.filter(({ request }) => request.view === "avatar" && request.azimuthDegrees === 0 && !request.skin);
  const distance = (capture: CaptureRecord): number => (capture.request.timeFraction === undefined ? 0 : Math.abs(capture.request.timeFraction - 0.5));
  const best = new Map<string, CaptureRecord>();
  for (const capture of front) {
    const current = best.get(capture.request.bodyShape);
    if (!current || distance(capture) < distance(current)) best.set(capture.request.bodyShape, capture);
  }
  return [...best.values()];
}

/** A Web API answer with ok: false, keeping Slack's own error code. */
export class SlackError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export function slackError(method: string, code: string): SlackError {
  switch (code) {
    case "not_in_channel": return new SlackError("Invite the Slack app to the channel (/invite @app) or grant chat:write.public.", code);
    case "channel_not_found": return new SlackError("SLACK_CHANNEL is not a channel name the app can see.", code);
    case "invalid_auth":
    case "not_authed":
    case "token_expired": return new SlackError("SLACK_BOT_TOKEN is not a valid bot token.", code);
    case "missing_scope": return new SlackError("The Slack app needs the chat:write and files:write scopes.", code);
    default: return new SlackError(`Slack answered ${code} to ${method}.`, code);
  }
}

interface SlackAnswer {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function createSlackComponent(components: SlackComponents): Promise<ISlackComponent> {
  const { config, logs } = components;
  const fetchImpl = components.fetch ?? globalThis.fetch;
  const log = logs.getLogger("slack");
  const token = await config.getString("SLACK_BOT_TOKEN");
  const channel = await config.getString("SLACK_CHANNEL");
  // SLACK_CHANNEL is a name, but uploads and chat.update take only an id: the one chat.postMessage answers with
  let channelId = channel;
  let channelResolved = SLACK_CHANNEL_ID.test(channel ?? "");
  if (!token) {
    log.info("slack notifications disabled: set SLACK_BOT_TOKEN and SLACK_CHANNEL to post every validated collection to a channel");
    return { enabled: false, collectionStarted: async () => undefined, itemValidated: async () => {}, collectionFinished: async () => {}, requestRefused: async () => {} };
  }
  if (!channel) throw new Error("SLACK_CHANNEL must be the name of the channel the validations go to (e.g. curation-notifications) when SLACK_BOT_TOKEN is set.");
  const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  async function send(what: string, url: string, init: RequestInit, retried = false): Promise<Response> {
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
      // on prd a call after a minute's idle (an item rendering) went unanswered while the next one, on a new
      // connection, went through: a call that only reads or prepares an upload is safe to send once more
      if (!retried && REPEATABLE.has(what)) {
        log.info("slack timed out, sending once more", { call: what });
        return send(what, url, init, true);
      }
      throw new Error(`Slack did not answer ${what} within ${TIMEOUT_MS / 1000} s.`);
    }
    if (res.status === 429 && !retried) {
      const seconds = Number(res.headers.get("retry-after") ?? "1");
      await sleep(Math.min(Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000, MAX_RETRY_WAIT_MS));
      return send(what, url, init, true);
    }
    return res;
  }

  /** One Web API method; JSON unless a URLSearchParams body is given (the file upload handshake is form-encoded). */
  async function call(method: string, body: Record<string, unknown> | URLSearchParams): Promise<SlackAnswer> {
    const form = body instanceof URLSearchParams;
    const res = await send(method, `${API}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8" },
      body: form ? body.toString() : JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Slack answered HTTP ${res.status} to ${method}.`);
    const answer: unknown = await res.json();
    if (!answer || typeof answer !== "object" || typeof (answer as SlackAnswer).ok !== "boolean") throw new Error(`Slack answered something that is not a Web API result to ${method}.`);
    const result = answer as SlackAnswer;
    if (!result.ok) throw slackError(method, result.error ?? "an unknown error");
    return result;
  }

  /** The first two steps of Slack's external upload: the file exists, not yet shared anywhere. */
  async function upload(filename: string, bytes: Uint8Array, alt: string): Promise<{ id: string; title: string }> {
    const ticket = await call("files.getUploadURLExternal", new URLSearchParams({ filename, length: String(bytes.byteLength), alt_txt: cut(alt, ALT_TXT_MAX) }));
    const uploadUrl = ticket.upload_url;
    const fileId = ticket.file_id;
    if (typeof uploadUrl !== "string" || typeof fileId !== "string") throw new Error("Slack answered files.getUploadURLExternal without an upload_url and file_id.");
    // a fresh Uint8Array sits on a plain ArrayBuffer, which is what fetch's BodyInit accepts
    const body = new Uint8Array(bytes.byteLength);
    body.set(bytes);
    const put = await send("the file upload", uploadUrl, { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
    if (!put.ok) throw new Error(`Slack answered HTTP ${put.status} to the file upload.`);
    return { id: fileId, title: alt };
  }

  /** The item's pictures uploaded, not yet shared anywhere: the thumbnail and one worn front view per body shape. */
  async function uploadImages({ item, thumbnail, captures }: ItemNotice): Promise<{ id: string; title: string }[]> {
    const name = itemName(item);
    const files: { id: string; title: string }[] = [];
    if (thumbnail) files.push(await upload("thumbnail.png", thumbnail, `${name} thumbnail`));
    for (const view of frontViews(captures)) files.push(await upload(`${view.request.id}.png`, view.bytes, `${name} worn, ${view.request.bodyShape}`));
    return files;
  }

  /** Waits until Slack has posted a shared file's message, so the next message lands after it. */
  async function shareLanded(fileId: string): Promise<void> {
    for (let waited = 0; waited < SHARE_WAIT_MAX_MS; waited += SHARE_POLL_MS) {
      let file: { shares?: { public?: object; private?: object } } | undefined;
      try {
        file = (await call("files.info", new URLSearchParams({ file: fileId }))).file as typeof file;
      } catch {
        // no files:read scope (or Slack hiccuped): a fixed pause instead of a lookup
        return sleep(SHARE_SETTLE_MS);
      }
      const shares = { ...file?.shares?.public, ...file?.shares?.private };
      if (Object.keys(shares).length > 0) return;
      await sleep(SHARE_POLL_MS);
    }
  }

  async function post(message: SlackMessage, threadTs?: string): Promise<string> {
    const answer = await call("chat.postMessage", { channel: channelId, ...(threadTs ? { thread_ts: threadTs } : {}), text: message.text, unfurl_links: false, unfurl_media: false, blocks: message.blocks });
    if (typeof answer.channel === "string") {
      channelId = answer.channel;
      channelResolved = true;
    }
    const ts = answer.ts;
    if (typeof ts !== "string") throw new Error("Slack answered chat.postMessage without a ts.");
    return ts;
  }

  /**
   * In the review thread when it is in the job's own channel, else a message of its own. Always posted to SLACK_CHANNEL,
   * never to the request's channel, so a request cannot send the bot anywhere else.
   */
  async function postRun(message: SlackMessage, review: SlackThread | undefined, context: Record<string, string>): Promise<SlackRun> {
    if (review && channelResolved && review.channel !== channelId) {
      log.warn("slack review thread is not in SLACK_CHANNEL: posting a message of its own", { ...context, channel: review.channel });
    } else if (review) {
      try {
        const ts = await post(message, review.threadTs);
        if (review.channel === channelId) return { message: ts, thread: review.threadTs };
        // the channel's id was only learned from this answer: the reply went to our channel under a ts that roots nothing there
        log.warn("slack review thread is not in SLACK_CHANNEL: posting a message of its own", { ...context, channel: review.channel });
        await call("chat.delete", { channel: channelId, ts }).catch((error: unknown) => log.warn("slack stray reply not deleted", { ...context, reason: reason(error) }));
      } catch (error) {
        if (!(error instanceof SlackError) || NO_FALLBACK.has(error.code)) throw error;
        log.warn("slack review thread refused the reply: posting a message of its own", { ...context, code: error.code });
      }
    }
    const ts = await post(message);
    return { message: ts, thread: ts };
  }

  return {
    enabled: true,
    async collectionStarted(request) {
      try {
        const run = await postRun(collectionMessage(request), request.slack, { validation: request.validationId });
        log.info("slack collection posted", { validation: request.validationId, ts: run.message, thread: run.thread });
        return run;
      } catch (error) {
        log.warn("slack collection message failed: no thread for this collection", { validation: request.validationId, reason: reason(error) });
        return undefined;
      }
    },
    async itemValidated(thread, notice) {
      const message = itemMessage(notice.item, notice.result, notice.size);
      try {
        // the findings are the record: pictures that cannot be uploaded leave a text-only reply, never none
        const files = await uploadImages(notice).catch((error: unknown) => {
          log.warn("slack item pictures failed: posting the item without them", { item: notice.item.itemId, reason: reason(error) });
          return [];
        });
        if (files.length === 0) {
          await call("chat.postMessage", { channel: channelId, thread_ts: thread, text: message.text, unfurl_links: false, unfurl_media: false, blocks: message.blocks });
          return;
        }
        // one message per item: its text as the upload's comment, its pictures right under it
        await call("files.completeUploadExternal", { files, channel_id: channelId, thread_ts: thread, initial_comment: asComment(message) });
        await shareLanded(files[0].id);
      } catch (error) {
        log.warn("slack item message failed", { item: notice.item.itemId, reason: reason(error) });
      }
    },
    async requestRefused(summary, why) {
      try {
        await postRun(refusedMessage(summary, why), summary.slack, { collection: summary.collectionId ?? "unknown" });
      } catch (error) {
        log.warn("slack refused-request message failed", { collection: summary.collectionId ?? "unknown", reason: reason(error) });
      }
    },
    async collectionFinished(ts, request, body, ms) {
      try {
        const message = collectionMessage(request, { body, ms });
        await call("chat.update", { channel: channelId, ts, text: message.text, blocks: message.blocks });
      } catch (error) {
        log.warn("slack collection verdict failed", { validation: request.validationId, reason: reason(error) });
      }
    }
  };
}
