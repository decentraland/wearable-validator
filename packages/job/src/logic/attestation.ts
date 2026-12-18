/**
 * What makes a passed verdict worth acting on without trusting who carries it: the content hash recomputed from what
 * was judged, and a signature with a secret the Builder does not hold.
 */
import { createHmac } from "node:crypto";
import hashing from "@dcl/hashing";
import type { IConfigComponent } from "@well-known-components/interfaces";
import type { CollectionResultBody } from "./review-job.js";
import type { ReviewItem } from "./review-request.js";

// as long as the Builder lets an approval run: an older pass is not acted on
const ATTESTATION_TTL_MS = 6 * 60 * 60_000;
// whoever holds a proof, the Builder included, can try secrets against it offline
const MIN_SECRET_BYTES = 32;

export interface Attestation {
  /** The exact JSON string that was signed: forwarded verbatim, parsed only once the signature is checked. */
  payload: string;
  signature: string;
}

/** The secret that signs passed verdicts, if any. The Builder knows its callback's, so with the same one it could forge them. */
export async function verdictSigningSecret(config: IConfigComponent): Promise<string | undefined> {
  const secret = await config.getString("VERDICT_SIGNING_SECRET");
  if (secret && secret === (await config.getString("BUILDER_CALLBACK_SECRET"))) throw new Error("VERDICT_SIGNING_SECRET is the same as BUILDER_CALLBACK_SECRET, which the Builder knows: set a different one.");
  if (secret && Buffer.byteLength(secret) < MIN_SECRET_BYTES) throw new Error(`VERDICT_SIGNING_SECRET is too short to be safe: set one of at least ${MIN_SECRET_BYTES} bytes.`);
  return secret;
}

/** The hash the Builder keeps for the item, which an approval puts on-chain: its entity metadata and its file hashes (ADR-32). */
export async function itemContentHash(item: Pick<ReviewItem, "metadata" | "contents">): Promise<string> {
  const content = Object.entries(item.contents).map(([file, hash]) => ({ file, hash }));
  return (await hashing.calculateMultipleHashesADR32(content, item.metadata)).hash;
}

export function attest(secret: string, body: CollectionResultBody, collectionName: string): Attestation {
  const payload = JSON.stringify({
    version: 1,
    validationId: body.validationId,
    collectionId: body.collectionId,
    collectionName,
    verdict: "passed",
    rulesVersion: body.rulesVersion,
    items: body.items.map(({ itemId, contentHash }) => ({ itemId, contentHash })),
    expiresAt: Date.now() + ATTESTATION_TTL_MS
  });
  return { payload, signature: `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}` };
}
