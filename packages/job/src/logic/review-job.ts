/**
 * The queue-driven validation: a collection published in the Builder has each of its items fetched, checked, rendered
 * and reviewed, and one result for the whole collection goes back to the Builder's callback. The task runs until the
 * queue is empty and exits, so it scales to zero between collections; a message is deleted only once the Builder has
 * the result, so a failure to reach the callback is retried by SQS.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { ILoggerComponent } from "@well-known-components/interfaces";
import { curatorReasons, fileSizeLimit, fixes, manifest, registry, signingViews, uniqueBytesTotal, unjudgedParts, validate, type CaptureRecord, type CuratorReason, type Finding, type Input, type Result, type Reviewer } from "@dcl-regenesislabs/wearable-validator";
import { CallbackRefused, type IBuilderComponent } from "../adapters/builder.js";
import type { IRendererComponent } from "../adapters/renderer.js";
import type { ISlackComponent, ItemSize } from "../adapters/slack.js";
import type { IWorkQueueComponent, QueueMessage } from "../adapters/work-queue.js";
import { attest, itemContentHash, type Attestation } from "./attestation.js";
import { runCodeChecks } from "./code-checks.js";
import { reviewListing, type ListingOutcome } from "./listing-review.js";
import { InvalidReviewRequest, parseReviewRequest, summarizeRequest, type ReviewItem, type ValidationRequest } from "./review-request.js";

const CODE_CHECKS_TIMEOUT_MS = 120_000;
// a transient SQS error must not end the drain: nothing relaunches this task until the next collection
const MAX_CONSECUTIVE_RECEIVE_FAILURES = 5;
// the Builder cannot take this body (malformed or too large), and validating again would build the same one
const BODY_REFUSED = new Set([400, 413]);
const isBodyRefused = (error: unknown): error is CallbackRefused => error instanceof CallbackRefused && BODY_REFUSED.has(error.status);
// the checks that need the renderer or the model: run after the code checks, with both
const MODEL_CHECKS = registry.filter((check) => check.group === "rendering" || check.group === "code").map((check) => check.name);
// a model check the model did not answer — its row is errored and `retryable`: the call failed, timed out or was rate
// limited, or the answer could not be read — is asked again after each of these waits, on the views already rendered.
// An inconclusive answer, no model, a request over budget or an unavailable model is never asked again: the same
// question would end the same way. Configurable as VISUAL_RETRY_DELAYS_MS; the library adapter's ai.maxRetries (0) is
// the SDK's own retry inside one call and stays off, so this is the only retry policy.
export const VISUAL_RETRY_DELAYS_MS = [10_000, 30_000];
// the file an item's finding points at starts with its body shape's folder: `male/shirt.glb` or `"male/shirt.glb" › Albedo`
const BODY_SHAPE = /^"?(male|female)\//i;

export interface ItemFinding {
  /** Rule-book id, e.g. M-01. */
  rule: string;
  check: string;
  severity: Finding["severity"];
  message: string;
  where?: string;
  bodyShape?: "male" | "female";
  measured?: number;
  limit?: number;
  fix?: string;
  docs?: string;
}

/** One item's result, for the content hash it was validated at. */
export interface ItemResult {
  itemId: string;
  contentHash: string;
  /** null: no verdict, with nothing failed — the item could not be validated, its content hash is not its content's, it is both an emote and a wearable, a visual check was not answered, or some checks cannot measure this kind of item. */
  passed: boolean | null;
  findings: ItemFinding[];
  /** What the model saw, one line per visual check it answered. */
  visualSummary?: string;
  /** Undecided because the validator cannot judge this kind of item, not because something went wrong. */
  unsupported?: boolean;
  /** Why the item could not be validated, or why it cannot pass whatever the checks found. */
  error?: string;
  /** Passed items of a passed collection only, with a signing secret: why a curator approves the collection instead of the signature. */
  needsCurator?: NeedsCurator;
  /** With an `unjudged` one only: the part of it the creator is told. The Builder shows it to them, so no doubt or failure of ours goes here. */
  curatorReasons?: CuratorReason[];
}

/** What a passed item adds to its result when it keeps the collection from being signed. */
type WhyCurator = Required<Pick<ItemResult, "needsCurator">> & Pick<ItemResult, "curatorReasons">;

export interface NeedsCurator {
  /** unjudged: a part no check judges · doubted: the listing review asked for a person · incomplete: the listing review did not finish. */
  kind: "unjudged" | "doubted" | "incomplete";
  reason: string;
}

/** What the Builder receives: the collection's verdict and one result per item. */
export interface CollectionResultBody {
  validationId: string;
  collectionId: string;
  /** passed: every item passed · rejected: one or more failed, and sending it again would not decide the rest · error: an item is undecided and the collection is not rejected, or (no items, not retryable) there is no result to give. */
  verdict: "passed" | "rejected" | "error";
  /** error only: nothing failed and every undecided item is one the validator cannot judge. */
  reason?: "unsupported";
  /** error only: sending the same collection again may decide it; false when every undecided item is one no new attempt decides. */
  retryable?: boolean;
  rulesVersion: string;
  items: ItemResult[];
  /** passed only, with a signing secret and no item that needs a curator: proves the verdict to a service that does not trust the Builder. */
  attestation?: Attestation;
}

export interface ReviewJobComponents {
  logs: ILoggerComponent;
  queue: IWorkQueueComponent;
  builder: IBuilderComponent;
  renderer: IRendererComponent;
  reviewer: Reviewer;
  slack: ISlackComponent;
  /** Waits before asking unanswered model checks again, one retry each (default VISUAL_RETRY_DELAYS_MS); [] turns retries off. */
  visualRetryDelaysMs?: number[];
  /** Waits `ms`, or less once `signal` aborts (stop() was called). Tests pass one that returns at once. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Signs passed verdicts whose every part was judged; unset, none carries an attestation. */
  verdictSigningSecret?: string;
}

export interface DrainOptions {
  maxRuntimeMs: number;
  /** Empty long polls in a row before the queue counts as drained. */
  emptyReceivesToExit: number;
}

const numeric = (value: number | string | undefined): number | undefined => (typeof value === "number" ? value : undefined);

/** VISUAL_RETRY_DELAYS_MS as the job reads it: comma-separated whole milliseconds; empty turns retries off; unset is the default. */
export function visualRetryDelays(value: string | undefined): number[] {
  if (value === undefined) return VISUAL_RETRY_DELAYS_MS;
  if (value.trim() === "") return [];
  const delays = value.split(",").map((part) => (/^\s*\d+\s*$/.test(part) ? Number(part) : NaN));
  if (delays.some((ms) => !Number.isSafeInteger(ms))) throw new Error(`VISUAL_RETRY_DELAYS_MS must be comma-separated whole milliseconds, such as 10000,30000, or empty for no retries; got "${value}".`);
  return delays;
}

const REASON_MAX_LENGTH = 300;

/**
 * The checks left without an answer, each with why, for the log: its name (marked when asking again would end the same
 * way), the reason the check gave (the model's own "inconclusive" summary, a refusal, a budget or a provider error) and
 * the model's stop reason when there was one. Long reasons are cut so one line stays readable.
 */
export function unansweredRows(visual: Result): { check: string; reason: string }[] {
  return visual.checks
    .filter((row) => row.status === "errored")
    .map((row) => {
      const why = (row.skipReason ?? "no reason given").replace(/\s+/g, " ").trim();
      const stop = row.review?.stopReason ? ` [stop: ${row.review.stopReason}]` : "";
      return { check: `${row.check}${row.retryable ? "" : " (not retryable)"}`, reason: `${row.check}: ${why.length > REASON_MAX_LENGTH ? `${why.slice(0, REASON_MAX_LENGTH)}…` : why}${stop}` };
    });
}

/** The checks worth asking the model again: unanswered, and the library says another try may answer them. */
const unanswered = (visual: Result): string[] => visual.checks.filter((row) => row.status === "errored" && row.retryable).map((row) => row.check);

function itemFinding(finding: Finding): ItemFinding {
  const shape = BODY_SHAPE.exec(finding.where ?? "")?.[1]?.toLowerCase() as ItemFinding["bodyShape"];
  return {
    rule: finding.rule,
    check: finding.check,
    severity: finding.severity,
    message: finding.message,
    ...(finding.where ? { where: finding.where } : {}),
    ...(shape ? { bodyShape: shape } : {}),
    ...(numeric(finding.measured) !== undefined ? { measured: numeric(finding.measured) } : {}),
    ...(numeric(finding.limit) !== undefined ? { limit: numeric(finding.limit) } : {}),
    ...(fixes[finding.check] ? { fix: fixes[finding.check] } : {}),
    docs: finding.docs
  };
}

/** The visual checks' verdict: failed if any row failed, passed when every row passed or only warned, else none. */
function visualVerdict(visual: Result): boolean | null {
  if (visual.passed !== null) return visual.passed;
  if (visual.checks.every((row) => row.status === "passed" || row.status === "warning")) return true;
  return visual.checks.some((row) => row.status === "failed") ? false : null;
}

/**
 * The item's size as the catalyst counts it — every file once, thumbnail and rarity image included — against its
 * ceiling, so Slack shows the same total the size check measures even when nothing fails. Not part of the Builder's
 * callback: its schema drops fields it does not know.
 */
export function sizeOf(item: ReviewItem, files: Map<string, Uint8Array>): ItemSize {
  const data = item.metadata.data as { category?: unknown } | undefined;
  const category = typeof data?.category === "string" ? data.category : undefined;
  return { bytes: uniqueBytesTotal(files.values()), limit: fileSizeLimit(item.itemType, category) };
}

// the Builder bounds the reason it stores
const NEEDS_CURATOR_REASON_MAX = 1000;

// and the creator's reasons: past either bound it refuses the whole result
const CURATOR_REASONS_MAX = 50;
const CURATOR_REASON_FILE_MAX = 1024;

function cutTo(max: number, text: string): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

const needsCurator = (kind: NeedsCurator["kind"], reason: string): NeedsCurator => ({ kind, reason: cutTo(NEEDS_CURATOR_REASON_MAX, reason) });

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)) || "an error without a message";

/** A passed item, with what its signature is decided on. */
interface JudgedItem {
  item: ReviewItem;
  result: ItemResult;
  files: Map<string, Uint8Array>;
  captures: CaptureRecord[];
}

/** The entity mode: metadata, the files, and the hash each file was published under, so content integrity is checked too. */
const entityInput = (item: ReviewItem, files: Map<string, Uint8Array>) => ({ files, metadata: item.metadata, content: Object.entries(item.contents).map(([file, hash]) => ({ file, hash })) }) satisfies Input;

/** The item's thumbnail, as its metadata names it. */
function thumbnailOf(item: ReviewItem, files: Map<string, Uint8Array>): Uint8Array | undefined {
  const path = typeof item.metadata.thumbnail === "string" ? item.metadata.thumbnail : "thumbnail.png";
  return files.get(path);
}

/**
 * Undecided only because the model gave an answer that asking again would repeat — it said it cannot judge the item,
 * or refused for good — with nothing failed. A check that threw (a render server crash, a timeout) has no model answer
 * and may still be decided by a new attempt.
 */
function cannotBeDecidedAgain(result: ItemResult, gate: Result, visual: Result): boolean {
  if (result.passed !== null || result.unsupported) return false;
  const errored = [...gate.checks, ...visual.checks].filter((row) => row.status === "errored");
  return errored.length > 0 && errored.every((row) => row.review && !row.retryable);
}

export function itemResult(item: ReviewItem, gate: Result, visual: Result): ItemResult {
  // no verdict from the code checks is no verdict for the item: a facial feature without errors (it is PNGs, no model
  // check can measure it) stays undecided; with an error the code checks already said false
  const passed = gate.passed === false ? false : gate.passed === null ? null : visualVerdict(visual);
  const rows = [...gate.checks, ...visual.checks];
  // undecided only because some checks cannot measure this kind of item, with nothing failed or unanswered: a person
  // decides, and sending it again would answer the same
  const unsupported = passed === null && rows.some((row) => row.status === "skipped" && row.coverage === "missing") && !rows.some((row) => row.status === "failed" || row.status === "errored");
  const visualRows = visual.checks;
  // a visual row the model answered carries its summary as the measured value
  const visualSummary = visualRows.filter((row) => row.review && row.measured && row.status !== "errored" && row.status !== "skipped").map((row) => `${row.check}: ${row.measured}`).join("\n");
  return {
    itemId: item.itemId,
    contentHash: item.contentHash,
    passed,
    findings: [...gate.findings, ...visual.findings].map(itemFinding),
    ...(visualSummary ? { visualSummary } : {}),
    ...(unsupported ? { unsupported } : {})
  };
}

/**
 * The first visual run with the checks asked again replacing theirs: their rows and their findings. A view is the
 * capture it was requested as (its request key): the retry is handed the first run's views and returns them, so only a
 * view the first run never drew is added, and none is listed twice. `passed` is null, as for any subset of the checks:
 * the item's verdict comes from the merged rows (visualVerdict).
 */
export function mergeVisual(first: Result, again: Result): Result {
  const redone = new Map(again.checks.map((row) => [row.check, row]));
  const checks = first.checks.map((row) => redone.get(row.check) ?? row);
  const findings = [...first.findings.filter((finding) => !redone.has(finding.check)), ...again.findings];
  const drawn = new Set(first.captures.map((capture) => capture.request.key));
  const captures = [...first.captures, ...again.captures.filter((capture) => !drawn.has(capture.request.key))];
  return {
    passed: null,
    checks,
    findings,
    captures,
    summary: {
      errors: findings.filter((f) => f.severity === "error").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
      checked: checks.filter((row) => row.status !== "skipped").length,
      skipped: checks.filter((row) => row.status === "skipped").length
    }
  };
}

/** `final`: undecided items no new attempt can decide — a request that cannot be vouched for (see `whyWithheld`), or a model that answered it cannot judge. */
export function collectionResult(request: ValidationRequest, items: ItemResult[], final: ReadonlySet<ItemResult> = new Set()): CollectionResultBody {
  const base = { validationId: request.validationId, collectionId: request.collectionId, rulesVersion: manifest.version, items };
  const undecided = items.filter((item) => item.passed === null);
  if (undecided.length === 0) return { ...base, verdict: items.some((item) => item.passed === false) ? "rejected" : "passed" };
  if (!undecided.every((item) => item.unsupported || final.has(item))) return { ...base, verdict: "error", retryable: true };
  // a failed item is the creator's to fix before a person looks at the items the validator cannot decide
  if (items.some((item) => item.passed === false)) return { ...base, verdict: "rejected" };
  return { ...base, verdict: "error", ...(undecided.every((item) => item.unsupported) ? { reason: "unsupported" } : {}), retryable: false };
}

/** Why the item cannot pass whatever the checks say, or undefined: the checks would not have judged all its content hash covers. */
async function whyWithheld(item: ReviewItem): Promise<string | undefined> {
  // judged as one kind only, so the other's data and files would pass unseen
  if ("emoteDataADR74" in item.metadata && "data" in item.metadata) return "The item's metadata describes both an emote (emoteDataADR74) and a wearable (data), and only one of them can be checked. Publish it as one or the other; until then a curator reviews it.";
  const computed = await itemContentHash(item);
  return computed === item.contentHash ? undefined : `The item's content hash is ${item.contentHash}, but its metadata and files hash to ${computed}. Save the item again in the Builder to refresh its hash; until then a curator reviews it.`;
}

/** The result of a withheld item: never a pass, though what failed still fails it. */
function withoutPass({ unsupported: _, ...result }: ItemResult, error: string): ItemResult {
  return { ...result, passed: result.passed === false ? false : null, error: result.error ? `${error} ${result.error}` : error };
}

/** No verdict and no point in sending the collection again: the Builder hands it to a person. */
function finalError({ validationId, collectionId }: Pick<ValidationRequest, "validationId" | "collectionId">): CollectionResultBody {
  return { validationId, collectionId, rulesVersion: manifest.version, items: [], verdict: "error", retryable: false };
}

export function createReviewJob(components: ReviewJobComponents) {
  const { logs, queue, builder, renderer, reviewer, slack, verdictSigningSecret } = components;
  const retryDelaysMs = components.visualRetryDelaysMs ?? VISUAL_RETRY_DELAYS_MS;
  const sleep = components.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {}));
  const log = logs.getLogger("review-job");
  if (!verdictSigningSecret) log.info("no VERDICT_SIGNING_SECRET: passed verdicts are not signed");
  let stopping = false;
  // stop() aborts it: a wait before a retry ends at once
  const stopped = new AbortController();
  // drain() sets it: a retry is started only if it fits in what is left of the runtime budget
  let deadline = Infinity;

  /** Why the checks are not asked again now, or undefined when they are. */
  function noRetry(checks: string[], delayMs: number): string | undefined {
    if (stopping) return "the job is stopping";
    // the checks run in series, and in a provider slowdown each call lasts the adapter's whole timeout: a retry is
    // started only if its wait plus that worst case ends before the runtime budget does
    if (Date.now() + delayMs + checks.length * manifest.ai.timeoutMs > deadline) return "the runtime budget left is too short";
    return undefined;
  }

  /**
   * Renders and reviews one item; the render server is started for it and stopped after, whatever happens. A model
   * check left unanswered is asked again while the server is still up, reusing the views it already drew, so one
   * failed call does not leave the item without a verdict.
   */
  async function renderAndReview(item: ReviewItem, input: Input): Promise<Result> {
    const drawer = await renderer.forItem(item.itemId);
    try {
      let visual = await validate(input, { checks: MODEL_CHECKS, services: { renderer: drawer, reviewer } });
      for (const delayMs of retryDelaysMs) {
        const checks = unanswered(visual);
        if (checks.length === 0) break;
        const skip = noRetry(checks, delayMs);
        if (skip) {
          log.warn("not asking the model again", { item: item.itemId, checks: checks.join(","), reason: skip });
          break;
        }
        log.info("asking the model again", { item: item.itemId, checks: checks.join(","), afterMs: delayMs });
        await sleep(delayMs, stopped.signal);
        if (stopping) break;
        visual = mergeVisual(visual, await validate(input, { checks, services: { renderer: drawer, reviewer }, captures: visual.captures }));
      }
      const stillUnanswered = unansweredRows(visual);
      if (stillUnanswered.length) log.warn("model checks still unanswered", { item: item.itemId, checks: stillUnanswered.map((row) => row.check).join(","), reasons: stillUnanswered.map((row) => row.reason).join(" | ") });
      return visual;
    } finally {
      await drawer.stop().catch(() => {});
    }
  }

  /** One item's result, with what Slack shows of it: the thumbnail and the rendered views. */
  async function validateItem(item: ReviewItem): Promise<{ result: ItemResult; thumbnail?: Uint8Array; captures: CaptureRecord[]; size?: ItemSize; files?: Map<string, Uint8Array>; final?: boolean }> {
    const started = Date.now();
    let files: Map<string, Uint8Array> | undefined;
    let size: ItemSize | undefined;
    try {
      files = await builder.fetchFiles(item);
      size = sizeOf(item, files);
      const input = entityInput(item, files);
      const gate = await runCodeChecks(input, { signal: new AbortController().signal, onProgress: () => {}, timeoutMs: CODE_CHECKS_TIMEOUT_MS });
      // curators look at the views whatever the code checks said, as a standalone run on the site does
      const visual = await renderAndReview(item, input);
      const result = itemResult(item, gate, visual);
      log.info("item validated", { item: item.itemId, passed: String(result.passed), ms: Date.now() - started });
      return { result, thumbnail: thumbnailOf(item, files), captures: visual.captures, size, files, final: cannotBeDecidedAgain(result, gate, visual) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log.warn("item could not be validated", { item: item.itemId, reason });
      return { result: { itemId: item.itemId, contentHash: item.contentHash, passed: null, findings: [], error: reason }, thumbnail: files && thumbnailOf(item, files), captures: [], size };
    }
  }

  /**
   * The first item the listing review does not clear, and why: a signature approves the collection with no human, so
   * one is enough, and the model is not asked about the rest.
   */
  async function firstNotCleared(collectionName: string, judged: JudgedItem[]): Promise<{ result: ItemResult; needs: NeedsCurator } | undefined> {
    // shifted, so that each item's files and views are freed once it is done
    for (let next = judged.shift(); next; next = judged.shift()) {
      const { reason, doubted } = await whyNotCleared(collectionName, next).catch((error: unknown) => ({ reason: messageOf(error), doubted: undefined }));
      if (reason !== undefined) return { result: next.result, needs: needsCurator(doubted ? "doubted" : "incomplete", reason) };
    }
    return undefined;
  }

  /** What rules out signing a passed item without rendering or asking the model: the parts no check judges. */
  function whyUnjudged(item: ReviewItem, result: ItemResult, files: Map<string, Uint8Array>): WhyCurator | undefined {
    try {
      const unjudged = unjudgedParts(entityInput(item, files), result.findings);
      if (unjudged.length === 0) return undefined;
      const reasons = curatorReasons(unjudged);
      // extra files last: they come one per file, and enough of them would push the other reasons past the cap
      const ordered = [...reasons.filter(({ code }) => code !== "extra-file"), ...reasons.filter(({ code }) => code === "extra-file")];
      const told = ordered.slice(0, CURATOR_REASONS_MAX).map(({ code, file }) => ({ code, ...(file && { file: cutTo(CURATOR_REASON_FILE_MAX, file) }) }));
      return { needsCurator: needsCurator("unjudged", unjudged.map(({ reason }) => reason).join("; ")), ...(told.length > 0 && { curatorReasons: told }) };
    } catch (error) {
      return { needsCurator: needsCurator("unjudged", messageOf(error)) };
    }
  }

  async function whyNotCleared(collectionName: string, { item, files, captures }: JudgedItem): Promise<ListingOutcome> {
    const late = noRetry(["listing"], 0);
    if (late) return { reason: late };
    const drawer = await renderer.forItem(item.itemId);
    // a hung render server must leave time for the model call; a timer holds at most 2^31 - 1 ms
    const renderMs = Math.floor(Math.min(Math.max(deadline - Date.now() - manifest.ai.timeoutMs, 0), 2 ** 31 - 1));
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(renderMs)]);
    const views = await signingViews(entityInput(item, files), drawer, captures, signal)
      .catch((error: unknown) => {
        if (signal.aborted) return stopping ? "the job is stopping" : "the renders did not finish in the runtime budget left";
        throw error;
      })
      .finally(() => drawer.stop().catch(() => {}));
    if (typeof views === "string") return { reason: views };
    const tooLate = noRetry(["listing"], 0);
    if (tooLate) return { reason: tooLate };
    const listing = { collectionName, metadata: item.metadata, thumbnail: thumbnailOf(item, files)!, rarityImage: files.get(String(item.metadata.image))!, ...views };
    let outcome = await reviewListing(reviewer, listing, stopped.signal);
    for (const delayMs of retryDelaysMs) {
      if (!outcome.retryable || noRetry(["listing"], delayMs)) break;
      await sleep(delayMs, stopped.signal);
      if (stopping) break;
      outcome = await reviewListing(reviewer, listing, stopped.signal);
    }
    return outcome;
  }

  /** Posts a final error, so the collection doesn't wait in review for a result. A body the Builder refuses is dropped: every redelivery would post the same one. */
  async function postFinalError(request: Pick<ValidationRequest, "validationId" | "collectionId">): Promise<"delete" | "retry"> {
    try {
      await builder.postResult(request.collectionId, finalError(request));
      return "delete";
    } catch (error) {
      const outcome = isBodyRefused(error) ? "delete" : "retry";
      log.error("could not post the final error", { validation: request.validationId, collection: request.collectionId, outcome, reason: error instanceof Error ? error.message : String(error) });
      return outcome;
    }
  }

  /** Posts the result; one whose body the Builder refuses is replaced by a final error, which needs no validating again. */
  async function postResult(request: ValidationRequest, body: CollectionResultBody): Promise<"delete" | "retry"> {
    try {
      await builder.postResult(request.collectionId, body);
      return "delete";
    } catch (error) {
      if (!isBodyRefused(error)) throw error;
      log.error("result refused: posting a final error instead", { validation: request.validationId, collection: request.collectionId, verdict: body.verdict, reason: error.message });
      return postFinalError(request);
    }
  }

  /** "delete" once the Builder has the result or the message can never be acted on; "retry" leaves it for SQS to redeliver. */
  async function process(message: QueueMessage): Promise<"delete" | "retry"> {
    const summary = summarizeRequest(message.body);
    const named = { id: message.id, collection: summary.collectionId ?? "unknown", validation: summary.validationId ?? "unknown", items: summary.items ?? 0 };
    log.info("request received", named);
    let request: ValidationRequest;
    try {
      request = parseReviewRequest(message.body);
    } catch (error) {
      if (!(error instanceof InvalidReviewRequest)) throw error;
      // never dropped unseen: the curators are told this collection gets no automatic review, and why
      log.error("request refused: not validated", { ...named, reason: error.message });
      await slack.requestRefused(summary, error.message);
      const { validationId, collectionId } = summary;
      return validationId && collectionId ? postFinalError({ validationId, collectionId }) : "delete";
    }
    // a collection of many items outlasts one visibility timeout: keep it hidden from other tasks while it is in hand
    const heartbeat = setInterval(() => void queue.extend(message.receiptHandle).catch(() => {}), (queue.visibilityTimeout * 1000) / 3);
    try {
      const started = Date.now();
      // nothing is kept after the job exits: the channel is where a curator sees each item, as it is validated
      const run = await slack.collectionStarted(request);
      const items: ItemResult[] = [];
      const final = new Set<ItemResult>();
      const judgedItems: JudgedItem[] = [];
      const needs = new Map<ItemResult, WhyCurator>();
      // a collection with an item that did not pass is never signed, so nothing more is judged
      let signable = Boolean(verdictSigningSecret);
      for (const item of request.items) {
        const { result: judged, thumbnail, captures, size, files, final: undecidable } = await validateItem(item);
        // a throw here would fail every redelivery the same way, and the Builder would never get a result
        const reason = await whyWithheld(item).catch((error: unknown) => `The item's content hash could not be recomputed (${messageOf(error)}); a curator reviews it.`);
        const result = reason ? withoutPass(judged, reason) : judged;
        if (reason || undecidable) final.add(result);
        if (reason) log.warn("pass withheld", { item: item.itemId, reason });
        items.push(result);
        if (run) await slack.itemValidated(run.thread, { item, result, thumbnail, captures, size });
        if (!signable) continue;
        if (result.passed !== true || !files) {
          signable = false;
          judgedItems.length = 0;
          continue;
        }
        const unjudged = whyUnjudged(item, result, files);
        if (unjudged) needs.set(result, unjudged);
        // one item is enough to leave the collection unsigned, so the listing review keeps nothing for the others
        if (needs.size > 0) judgedItems.length = 0;
        else if (request.collectionName) judgedItems.push({ item, result, files, captures: captures.filter(({ request: view }) => !view.skin && !view.hair) });
      }
      let body = collectionResult(request, items, final);
      if (verdictSigningSecret && signable && body.verdict === "passed") {
        if (needs.size === 0 && !request.collectionName) needs.set(items[0], { needsCurator: needsCurator("incomplete", "the request names no collection, and the marketplace shows its name") });
        if (needs.size === 0) {
          const notCleared = await firstNotCleared(request.collectionName!, judgedItems);
          if (notCleared) needs.set(notCleared.result, { needsCurator: notCleared.needs });
        }
        if (needs.size > 0) {
          const [[first, { needsCurator: why }]] = needs;
          log.warn("a pass of this collection will not be signed", { collection: request.collectionId, items: needs.size, item: first.itemId, kind: why.kind, reason: why.reason });
          body = { ...body, items: items.map((result) => ({ ...result, ...needs.get(result) })) };
        } else body.attestation = attest(verdictSigningSecret, body, request.collectionName!);
      }
      if (run) await slack.collectionFinished(run.message, request, body, Date.now() - started);
      const outcome = await postResult(request, body);
      log.info("collection validated", { validation: request.validationId, collection: request.collectionId, items: items.length, verdict: body.verdict, ms: Date.now() - started });
      return outcome;
    } catch (error) {
      // a refusal here is a misconfiguration (a wrong secret answers 401), which no redelivery fixes
      const level = error instanceof CallbackRefused ? "error" : "warn";
      log[level]("could not post the result: left on the queue to retry", { validation: request.validationId, reason: error instanceof Error ? error.message : String(error) });
      return "retry";
    } finally {
      clearInterval(heartbeat);
    }
  }

  return {
    process,
    /** The collection in hand finishes, with no more waits or retries; then the drain ends. */
    stop(): void {
      stopping = true;
      stopped.abort();
    },
    /** Works through the queue until it is empty, the runtime budget is spent or stop() is called. */
    async drain(options: DrainOptions): Promise<number> {
      deadline = Date.now() + options.maxRuntimeMs;
      let processed = 0;
      let empty = 0;
      let failures = 0;
      while (!stopping && Date.now() < deadline) {
        let message;
        try {
          message = await queue.receive();
          failures = 0;
        } catch (error) {
          failures++;
          log.warn("could not read the work queue", { failures, reason: error instanceof Error ? error.message : String(error) });
          if (failures >= MAX_CONSECUTIVE_RECEIVE_FAILURES) break;
          await new Promise((resolve) => setTimeout(resolve, 1000 * failures));
          continue;
        }
        if (!message) {
          if (++empty >= options.emptyReceivesToExit) break;
          continue;
        }
        empty = 0;
        if ((await process(message)) === "delete") {
          // a failed delete only means the message comes back; the Builder gets the same result twice
          await queue.delete(message.receiptHandle).catch((error: unknown) => log.warn("could not delete a handled message", { id: message.id, reason: error instanceof Error ? error.message : String(error) }));
        }
        processed++;
      }
      log.info("drain finished", { processed, stopped: String(stopping) });
      return processed;
    }
  };
}
