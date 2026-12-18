# Builder integration

When a creator publishes a collection, the Builder asks for a validation; the validator checks, renders and reviews
every item and posts one result for the collection back. Nothing waits on it.

The Builder asks again for the same collection on other occasions, each with a new `validationId`: when the creator
requests another review, when they publish changes to a collection that is out, when an item is edited after a pass,
and when a run got no answer (section 3). Third-party and linked collections are never sent: they go to a curator.

```
builder-server ──request──▶ topic ──▶ queue ──▶ validation job ──▶ POST …/validation-result ──▶ builder-server
                                                     │
                                                     └── GET …/v1/storage/contents/:hash   (each item's files)
```

The callback is optional on the job's side: without `BUILDER_CALLBACK_SECRET` the job posts nothing back and deletes
each message once it is validated, so the Slack channel is the result. That only suits a Builder that does not act on
verdicts. With the Builder's review flow on (section 3) a request that gets no answer keeps the collection "under
review" and is sent again, so run the job with the secret there. The Builder holds the same secret as
`WEARABLE_VALIDATOR_CALLBACK_SECRET`; without it every callback is answered 401.

The job sleeps between collections: the queue wakes it, it drains the queue and exits. A message is deleted only once
the callback answers 2xx, when it names no collection to answer for, or when the callback refuses even the final error's
body (a 400 or 413: see Retries below); if the callback cannot be reached, or refuses the call itself (any other 4xx,
such as a 401 or 404), the message stays on the queue and the whole collection is validated again (three tries, then a
dead-letter queue).

## 1. The request

Published on the events topic, one per collection and attempt:

```json
{
  "type": "builder",
  "subType": "collection-validation-requested",
  "key": "<collection id>",
  "timestamp": 1790000000000,
  "metadata": {
    "validationId": "<uuid, new for every attempt>",
    "collectionId": "<collection uuid>",
    "items": [
      {
        "itemId": "<item uuid>",
        "contentHash": "<the item's content hash>",
        "metadata": { "…": "the entity metadata the Builder would deploy (@dcl/schemas shape)" },
        "contents": { "male/shirt.glb": "<hash>", "thumbnail.png": "<hash>", "image.png": "<hash>" }
      }
    ],
    "slack": { "channel": "<channel id, C… or G…>", "threadTs": "<ts of the review thread's root>" }
  }
}
```

- Publish it with the SNS message attributes `type` = `builder` and `subType` = `collection-validation-requested`, as the
  other events on the topic carry theirs: the queue's subscription filters on them.
- 1 to 50 items; each lists 1 to 256 files as `path → hash` (the rule book's `fileSize.maxEntries`). Paths are relative and stay inside the item.
- An emote is told by `metadata.emoteDataADR74`; anything else is a wearable.
- Each file is downloaded from `<builder api>/v1/storage/contents/<hash>`, at most 32 MB per item. The Builder's address is the
  job's own configuration, never taken from the request.
- `slack` is optional: the collection's review thread in the curators' channel. With it, the run's message, every item
  reply and a "not validated" message go into that thread instead of a thread of their own. It is used only when
  `channel` is the job's own `SLACK_CHANNEL`; another channel, a malformed value, or a thread Slack no longer finds gets
  a message of its own, as without it. It never makes a request invalid.
- A request that does not match this shape is not retried: it is logged, the curators' channel gets a "not validated" message naming the collection (when the request names one) and the reason, and, when both ids are readable, the callback gets a final error (`verdict: "error"`, `retryable: false`, no items); if that post fails the queue redelivers the message. With an id missing or malformed there is no callback, and the Builder's sweep (section 3) sends the request again. The Builder checks only the item count and the message size before sending: over 50 items or 240 KB it sends nothing and tells the curators.

## 2. The callback

`POST <builder api>/v1/collections/:collectionId/validation-result`:

```json
{
  "validationId": "<as received>",
  "collectionId": "<as received>",
  "verdict": "rejected",
  "rulesVersion": "<the rules manifest's version, e.g. 0.8.9>",
  "items": [
    {
      "itemId": "<item uuid>",
      "contentHash": "<as received>",
      "passed": false,
      "findings": [
        { "rule": "S-05", "check": "file-size", "severity": "error", "message": "The item totals 4.03 MB; the limit for an emote is 3 MB …", "measured": 4228654, "limit": 3145728, "fix": "…", "docs": "https://…" }
      ],
      "visualSummary": "thumbnail-honesty: Compared the thumbnail with 20 rendered views. …"
    }
  ]
}
```

- `verdict`: `passed` when every item passed; `rejected` when one or more failed and every other item is decided or
  one the validator cannot judge (`passed: null`, `unsupported: true`): the creator fixes the failed items first;
  `error` when an item is undecided (`passed: null`) and the collection is not rejected, or when there is no result to give.
- With `error`: `reason: "unsupported"` and `retryable: false` when nothing failed and every undecided item is one the
  validator cannot judge — send it to a person. `retryable: false` with no `reason` and no `items` when the request was
  refused or the callback refused the result: send it to a person too. Otherwise `retryable: true`: send the collection
  again with a new `validationId`.
- `rulesVersion` is the rules manifest's `version`, not the package's.
- An item that could not be validated carries `error` with why; the others are still reported.
- Findings carry `where` (the file, mesh or bone) when the finding points at one, `bodyShape` (`male` / `female`) when
  it points at one body shape's file, and `measured` / `limit` only when they are numbers. `check` is the check's id
  (`file-size`); its title is in the package's `checks`. `message` already ends with how to fix what it found; `fix`
  is the check's general guidance, so showing both repeats it.
- `measured > limit` does not mean the item fails: read `severity`. A `warning` can exceed its `limit`; for example
  a triangle count up to 10% over its budget (`triangles.warningMarginRatio` in the rules) is a warning and the
  item passes. Show it as something to look at, not as a violation.
- Retries: on a network error, a 5xx, a 408 or a 429 the job posts again with backoff. After a 400 or a 413 it posts a
  final error in the result's place instead of validating the collection again; if that is refused the same way, the
  message is deleted. Any other answer leaves the message on the queue, so the whole collection is validated again,
  renders included, until the queue gives up: a 401 or a 404 is expensive. Answer 204 for every result you can read,
  also for one you already have or that is no longer the latest.
- The Builder's schema requires `validationId`, `collectionId`, `verdict`, `rulesVersion` and `items`, which can be
  empty; per item `itemId`, `contentHash`, `passed` and `findings`; per finding `rule`, `check`, `severity` and
  `message`. It takes at most 50 items and 1000 findings per item, in a body of at most 5 MB. Unknown top-level keys are
  dropped; unknown keys in an item or a finding are kept.
- What gets a signed, readable result a 400: a `collectionId` in the body that differs from the one in the path, or a
  field over the schema's bounds. Ids and `rulesVersion` match `^[A-Za-z0-9._:+-]+$` and are at most 64 characters;
  `contentHash`, `rule`, `check` and `reason` at most 256; `where` 1024; `docs` 2048; `message`, `fix` and `error`
  10000; `visualSummary` 50000. A body over 5 MB gets a 413. A collection that is busy gets a 503, which the job posts
  again. An unknown or deleted collection gets 204.

### Authenticating the callback

Every call carries two headers, computed with a secret both sides share:

- `x-wearable-validator-timestamp`: milliseconds since the epoch
- `x-wearable-validator-signature`: `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>`

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function isFromValidator(rawBody: string, timestamp: string, header: string, secret: string): boolean {
  const sent = Number(timestamp);
  if (!Number.isFinite(sent) || Math.abs(Date.now() - sent) > 5 * 60_000) return false; // refuse replays
  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
  return expected.length === header.length && timingSafeEqual(Buffer.from(expected), Buffer.from(header));
}
```

Compute it over the raw body, before JSON parsing.

## 3. What the Builder does with it

How builder-server (`src/Curation/AutoCuration.*` and `src/Curation/AutoApproval.*`) behaves around the contract, last
checked against decentraland/builder-server#896 at `2424b3a`. It is the Builder's to change; it is written here
because it decides what a missing or refused answer costs, and what a pass is worth.

- **Three feature flags.** `builder-auto-curation`: the Builder sends requests. `builder-auto-curation-review-flow`:
  the verdicts are stored and act, creators see them, and the limits and the sweep below apply.
  `builder-automatic-approval`: a signed pass approves the collection on-chain, with no curator; it is also the kill
  switch, and turning it off hands any approval under way to a curator. Each does nothing unless the ones before it are
  on, and the first sends nothing unless the Builder's SNS topic is configured. The callback route answers whatever the
  flags.
- **The verdicts.** `passed` approves the collection only when it is signed (`attestation`) and the Builder can
  approve it (below); otherwise the collection waits for a curator. `rejected` marks the collection as rejected by the
  validator, and the creator sees the findings. `error` with `reason: "unsupported"` hands it to a curator; `error` with
  `retryable: true` is sent again; any other `error` goes to a curator too, including the final error of a refused
  request or result. The Builder takes `verdict` as sent and does not derive it from the items. A curator's decision
  made after the run started stands.
- **Automatic approval.** A signed pass that is neither informational nor stale is approved when it covers, with their
  current hashes, every item that differs from the chain (every item if the collection was never approved), none of
  them is a smart wearable, and fewer than 50 approvals were requested that UTC day. The Builder records the request
  and a separate approval job, the only one holding the approving wallet (a Curators Committee member whose key lives
  in AWS KMS), checks the signature and the items' hashes again and approves on-chain: `rescueItems`, the Catalyst
  deployment, then `setApproved`. Changes to an approved collection go the same way, without `setApproved`. While it
  runs the collection is out of the curators' queue and takes no changes; if it fails, or gets no answer in 6 hours,
  a curator takes over. The job never sees this repo's code: it only needs the same `VERDICT_SIGNING_SECRET`.
- **What the validator leaves to a person.** An item the job does not sign, such as a smart wearable or an emote with
  sound or social outcomes, keeps the whole pass unsigned, so a curator decides. The Builder also refuses smart
  wearables on its own. An item whose texts or pictures the AI review left to a person (`doubtedContentHash`) stays with a
  curator, whatever a later run says, until its content changes.
- **After a curator's rejection.** A run started while the last curator decision is a rejection is informational: its
  verdict is shown but neither rejects nor approves, and a curator decides. Only a later curator approval ends this. A
  creator's request that changes nothing since the last run is recorded as an appeal, not a new run.
- **Items edited during the run.** For a `passed` or `rejected` verdict the Builder compares each `contentHash` with
  the item's current one and marks the ones that changed as stale: their findings are not shown, and a stale pass is
  never approved.
- **Coverage.** Every request carries each item that differs from the chain, also the ones already judged, so a pass
  covers all that would go live.
- **The daily limit.** 5 automated reviews per creator per day, across all their collections, reset at 00:00 UTC.
  Publishing, a requested review and published changes count; runs the Builder starts on its own do not. Past the
  limit a requested review is refused (429) and published changes go to a curator without an automated run.
- **The sweep.** Every 10 minutes the Builder looks for runs started more than 2 hours ago without a verdict, and for
  those that ended in a retryable error, and sends them again with a new `validationId` and the items' current
  content: up to 3 times, within 7 days, unless a curator decided meanwhile. After the third it stops and tells the
  curators. The same sweep validates again, up to 5 times a day per collection, a collection under review whose items
  were edited after a verdict, after a failed approval or after an appeal. A result for a `validationId` that is no
  longer the latest is answered 204 and ignored.

## Trying it locally

`npm run poc -- [collection contract address] [items]` runs the whole path on a laptop (needs Docker): a real SQS queue
(ElasticMQ), a stand-in Builder that serves the items' files and checks the signature, and the job rendering on the
native render server. The collection is a published one from decentraland.zone, standing in for a Builder collection.
