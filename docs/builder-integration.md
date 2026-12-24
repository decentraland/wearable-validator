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
    "collectionName": "<the collection's name, as it goes on-chain>",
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
- `collectionName` is optional, 1 to 256 characters. Without a usable one the collection is validated as usual, but a
  `passed` result is not signed: the marketplace shows the name, so it is judged and signed with the items.
- 1 to 50 items; each lists 1 to 256 files as `path → hash` (the rule book's `fileSize.maxEntries`). Paths are relative and stay inside the item.
- An emote is told by `metadata.emoteDataADR74`; anything else is a wearable. An item with both `emoteDataADR74` and
  `data` is checked as one only, so it never passes.
- `contentHash` is the ADR-32 hash of `metadata` and `contents` (`calculateMultipleHashesADR32` in `@dcl/hashing`), as the
  Builder keeps it and an approval puts it on-chain. The job recomputes it: an item whose hash differs never passes.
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
  "rulesVersion": "<the rules manifest's version, e.g. 0.8.10>",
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

- `verdict`: `passed` when every item passed; `rejected` when one or more failed and every other item is decided, one
  the validator cannot judge (`passed: null`, `unsupported: true`) or one that cannot pass whatever the checks
  say (`passed: null`, `error`: its `contentHash` is not the hash of its metadata and files, or it is both an emote and a
  wearable) or one only a curator can decide (`passed: null`: the model answered it cannot judge it, flagged its code in
  an answer that cannot be read, or its code is too large to review): the creator fixes the failed items first;
  `error` when an item is undecided (`passed: null`) and the collection is not rejected, or when there is no result to give.
- With `error`: `reason: "unsupported"` and `retryable: false` when nothing failed and every undecided item is one the
  validator cannot judge — send it to a person. `retryable: false` without a `reason` when nothing failed
  and every undecided item is one of those, one that cannot pass, or one only a curator can decide, with at
  least one of the latter two: also for a person, since sending the same content again ends the same way. A model that
  could not be reached (a failed, refused or rate-limited call, a missing login) leaves the error retryable. `retryable: false` with no `reason` and no `items`
  when the request was refused or the callback refused the result: send it to a person too. Otherwise `retryable: true`:
  send the collection again with a new `validationId`.
- `rulesVersion` is the rules manifest's `version`, not the package's.
- A file whose bytes do not match its hash in `contents` fails its item (`content-integrity`).
- An item that could not be validated, or that cannot pass, carries `error` with why (the latter also keeps
  what the checks found); the others are still reported.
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
  10000; `visualSummary` 50000; `curatorReasons` at most 50 per item, each `file` 1024. A body over 5 MB gets a 413. A collection that is busy gets a 503, which the job posts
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

### The attestation

With `VERDICT_SIGNING_SECRET` set, a `passed` result whose every part was judged also carries proof of the verdict for a
service that does not trust the Builder (the one that approves collections on-chain):

```json
"attestation": { "payload": "{\"version\":1,…}", "signature": "sha256=<hex HMAC-SHA256 of payload>" }
```

`payload` is the exact string that was signed. Parsed:

```json
{
  "version": 1,
  "validationId": "<as received>",
  "collectionId": "<as received>",
  "collectionName": "<as received>",
  "verdict": "passed",
  "rulesVersion": "0.8.10",
  "items": [{ "itemId": "<item uuid>", "contentHash": "<recomputed by the job>" }],
  "expiresAt": 1790086400000
}
```

- The Builder stores and forwards both strings verbatim. It does not hold the secret, so it cannot check or forge them.
- The service that acts on it checks the signature over `payload` before parsing it, then `expiresAt` (milliseconds since
  the epoch, 6 hours after signing) and that `verdict` is `passed`, the only one ever signed. It compares
  `collectionName` with the name on-chain, and each `contentHash` with the item it is about to approve. Only
  `contentHash` ties the verdict to content, and only the items listed were judged: `itemId` and `collectionId` are the
  Builder's word.
- `contentHash` does not cover what the contract itself stores for an item, such as its name, description and category.
  The approving service writes those from the metadata that hashes to `contentHash`, or checks that they match it.
- An item missing from `items` blocks the approval: the service refuses when any item it would approve has a hash that is
  not listed, since the Builder chooses which items to send.
- A proof stays valid for its 6 hours whatever happens next. Right before approving, the service checks that it belongs
  to the collection's latest review and that no curator has rejected the collection since.
- Check the signature in constant time, as the callback's above, and only then parse `payload`:

  ```ts
  const expected = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
  const valid = expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  ```

- `rejected` and `error` results never carry it, and neither does a `passed` one with a part nobody judged (below).
- Deploy order: builder-server first. It drops the result fields it does not know without an error, so until it knows
  `attestation` every proof would be lost. Set the secret once builder-server stores the field.

#### When a `passed` result is not signed

`contentHash` covers the whole metadata and every file, and a signature approves them with no human. So one item with a
part nobody judged leaves its collection without `attestation`, and a curator approves it as without signing. The
verdict and the findings stay the same; the items that keep it from being signed carry `needsCurator` (below), and the
job logs the first of them (`a pass of this collection will not be signed`). It happens when an item has:

- a file that is not a representation's `mainFile`, the thumbnail or the rarity image, nor a copy of one (same hash),
  whether a representation lists it or not. An emote's sound is one: its format and length are checked, but nothing
  listens to it.
- code: any `.js` file or `scene.json`. A smart wearable always goes to a curator.
- `startAnimation`, `outcomes` or `randomizeOutcomes`: a social emote's outcomes and second avatar are not rendered.
- a metadata field that no check reads; the schema lets unknown ones through.
- a thumbnail or `image.png` with any PNG chunk besides the pixels, `sRGB`, `bKGD` and `pHYs`. A colour profile or gamma
  can make a browser show another picture than the one judged. The Builder's own drawings have none.
- an `image.png` that is not what the Builder draws, the thumbnail over its rarity's background (the limits are
  `rarityImage` in the rules), or an animated thumbnail or `image.png`. Images drawn before April 2024 have other colours
  and are not signed until the Builder draws them again.
- a `thumbnail-honesty` warning (the thumbnail may not show the item) or a `qr-code` one (an image was not scanned).
- a model that cannot be read.
- an emote that takes more than `signing.maxMoments` moments to review (below), an avatar clip with no length (a single
  pose), a prop's clip longer than the avatar's, or a prop whose scale is animated along curves (`CUBICSPLINE`).
- a colour texture that is not a readable PNG or JPEG, or any picture wider or taller than `signing.maxImageEdge`: the
  model would get it shrunk. Only an emote's textures can be that large and still pass.
- texts or pictures the listing review does not clear. No answer, after the usual retries, is not a clearance. It does not
  judge copyright.

#### `needsCurator`

With `VERDICT_SIGNING_SECRET` set, a `passed` result without `attestation` says why on its items: each item that keeps
it from being signed carries `needsCurator`, which a curator reads as sent (English, for an internal audience):

```json
"needsCurator": { "kind": "unjudged", "reason": "no check listens to \"male/sound.mp3\"" }
```

- `unjudged`: the item holds parts no check judges (the list above, except the listing review), or they could not be
  listed. Every such item carries it, with all its parts joined by `; `.
- `doubted`: the listing review read the item and asked for a person; `reason` is the model's summary. The Builder
  remembers the item's `contentHash` and leaves that exact content to a curator if it comes again; changed content has
  another hash and is reviewed anew. The hash covers the item, not the collection name: a doubt about the name alone is
  remembered only while the item stays the same. The model also asks for a person when it cannot make out a text or a
  picture, so a render that came out wrong leaves that content to a curator too: it errs on the safe side.
- `incomplete`: the listing review did not finish: no answer after the usual retries, renders that did not fit in the
  runtime left, the job stopping, an answer that did not cover every image or answered another prompt, or a request
  without `collectionName` (then the first item carries it, when no item is `unjudged`). Not a doubt: the same content
  may be reviewed again.

The listing review only runs when no item is `unjudged`, and stops at the first item it does not clear, so at most one
item is `doubted` or `incomplete`, and the items after it are not reviewed. `reason` is at most 1,000 characters.
Rejected and `error` results, and every result without the secret, carry neither `needsCurator` nor `curatorReasons`.

#### `curatorReasons`

What the creator may be told of an `unjudged` item, on the same item. The Builder shows it to them, so `needsCurator`,
with its doubts and our own failures, stays between the validator and the curators:

```json
"curatorReasons": [{ "code": "emote-sound" }, { "code": "extra-file", "file": "notes.txt" }]
```

| `code` | The item has |
|---|---|
| `smart-wearable` | code; its other files are not told apart |
| `emote-sound` | an emote's sound |
| `social-emote` | a social emote's outcomes |
| `extra-file` | a file items don't use, named in `file` without its body shape's folder |
| `thumbnail-format` | an animated thumbnail, or one with a colour profile or other extra chunk |
| `item-image` | an `image.png` that is not what the Builder draws; saving the thumbnail draws it again |
| `thumbnail-honesty` | the warning that the thumbnail may not show the item |
| `qr-code` | the warning that an image was not scanned |

Each code, with its file, is sent once per item. The job keeps the first 50, extra files last, and cuts a `file` to 1024
characters: over either limit the Builder refuses the whole result. An item with none of these has no `curatorReasons`:
a `doubted` or `incomplete` one, a metadata field no check reads, a model that cannot be read, or parts that could not be
listed. The site turns the codes into text and ignores the ones it does not know, so add a code there before relying on
it. Deploy builder-server first: until it knows the field it keeps it unchecked, as any unknown key in an item.

A request without `collectionName` is not signed either, nor one whose renders and model call do not fit in what is left
of the job's runtime: the result is then posted unsigned, with `needsCurator` (`incomplete` unless an item is `unjudged`).

The listing review runs after every item is validated, only with the secret set, when the collection passed and nothing
above applies. It asks the model about each item's name, description, tags and translations with the collection's name,
its thumbnail and `image.png`, and these pictures, of one body shape when both use the same model:

- the renders the checks used, without the motion pass and without the tint pass of a wearable with recolourable parts.
- a wearable's fourth side (270 degrees), worn and alone, and the item alone tilted 30 degrees to show its top and its
  bottom. 30 degrees is the most the render server tilts, and it does not tilt a worn item or an emote.
- an emote at a random moment of every half second of its clip, and at more where a prop appears or moves far, from two
  opposite sides at a random angle. Its props are judged on these stills, not on the whole clip.
- the model's textures, except normal, roughness and occlusion maps, without colour profiles (the player ignores them).

That is one model call for most wearables and up to four at once for an emote; an item that needs more than
`signing.maxReviewCalls` is not signed. The numbers are `signing` in the rules.

Other warnings do not prevent the signature: they are about parts that were judged.

## 3. What the Builder does with it

How builder-server (`src/Curation/AutoCuration.*` and `src/Curation/AutoApproval.*`) behaves around the contract, last
checked against builder-server `master` at `e2e4f08`. It is the Builder's to change; it is written here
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
  them is a smart wearable, and fewer than 50 approvals were requested in the last 24 hours
  (`AUTO_APPROVAL_DAILY_LIMIT` can lower that number, never raise it). The Builder records the
  request and a separate approval job, the only one holding the approving wallet (a Curators Committee member whose key
  lives in AWS KMS), checks the signature and the items' hashes again and approves on-chain: `rescueItems`, the
  Catalyst deployment, then `setApproved`. Changes to an approved collection go the same way, without `setApproved`.
  While it runs the collection is out of the curators' queue and takes no changes; if it fails, or gets no answer in 6
  hours, a curator takes over. The job does not take the Builder's word for the limit or the kill switch: it reads
  `builder-automatic-approval` itself, before starting and again before `setApproved`, and counts its own wallet's
  approvals of the last 24 hours on-chain. The job never sees this repo's code; the only secret it shares with the
  validator is `VERDICT_SIGNING_SECRET`.
- **What the validator leaves to a person.** An item the job does not sign, such as a smart wearable or an emote with
  sound or social outcomes, keeps the whole pass unsigned, so a curator decides. The Builder also refuses smart
  wearables on its own. An item whose texts or pictures the AI review left to a person (`needsCurator` of kind `doubted`, or the
  `doubtedContentHash` older builds sent) stays with a curator, whatever a later run says, until its content changes.
  Curators see each item's `needsCurator` reason; creators never do, only its `curatorReasons`.
- **After a curator's rejection.** A requested review is refused (409): the creator submits changes instead. A run
  started by those changes, by an edit or by an appeal while the last curator decision is a rejection is informational:
  its verdict is shown but neither rejects nor approves, and a curator decides. Only a later curator approval ends
  this. A creator can appeal a rejection explicitly, with an optional note; a request that changes nothing since a
  rejection is recorded as an appeal, not a new run.
- **Other refused requests (409).** A requested review of an approved collection with nothing new, a run already in
  progress, nothing changed since the last run, or a collection too large to validate.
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
  curators. The same sweep validates again, up to 5 times a day per collection (edit runs, not counted against the creator), a collection under review whose items
  were edited after a verdict, after a failed approval or after an appeal. A result for a `validationId` that is no
  longer the latest is answered 204 and ignored.

## Trying it locally

`npm run poc -- [collection contract address] [items]` runs the whole path on a laptop (needs Docker): a real SQS queue
(ElasticMQ), a stand-in Builder that serves the items' files and checks the signature, and the job rendering on the
native render server. The collection is a published one from decentraland.zone, standing in for a Builder collection.
