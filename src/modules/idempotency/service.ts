/**
 * What a key answers, and who may work under it.
 *
 * Most routes store their answer when they end well, and a repeated request
 * gets it back (`src/plugins/idempotency.ts`). A route that delivers a message
 * cannot wait for the end: if Meta takes the message and the answer is lost,
 * nothing would remember the key, and the next request would send a copy. Such
 * a route claims the key before it calls Meta (`claimKey`):
 *
 *   nobody has it     → claimed, in progress; the caller may send
 *   finished well     → the stored answer
 *   in progress       → 409 IDEMPOTENCY_IN_PROGRESS
 *   nobody knows      → 409 SEND_OUTCOME_UNKNOWN, and never sent under this key
 *   surely not sent   → no record: the key is free
 *
 * **A claim is stored as the answer the key gives meanwhile, a 409.** So the
 * table needs no new column, and a process of an earlier version, which gives
 * back whatever is stored, does not send over a claim either.
 */

import { createHash } from "node:crypto";

import type { IdempotencyRecord } from "@db/schema/index.js";

import { errors } from "@/lib/errors.js";

import { claimRecord, findIdempotencyRecord } from "./repository.js";

/** How long the answer of a request that ended well is given back. */
export const TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a claim is taken as still running. Longer than a call to Meta can
 * take (10 s to connect, 10 s to answer, 10 s for the body). After it the
 * process that claimed the key is dead, and Meta may have been called: the
 * outcome is unknown, never free.
 */
export const CLAIM_RUNS_MS = 40_000;

const RETRY_AFTER_SECONDS = 2;

export interface Claim {
  appId: string;
  key: string;
  requestHash: string;
}

export interface StoredAnswer {
  status: number;
  body: unknown;
}

export function hashBody(body: unknown): string {
  const serialized = body === undefined || body === null ? "" : JSON.stringify(body);
  return createHash("sha256").update(serialized).digest("hex");
}

function storedErrorCode(record: IdempotencyRecord): unknown {
  return (record.responseBodyJson as { error?: { code?: unknown } } | null)?.error?.code;
}

/** The answer a record gives to a request: the stored one, or the reason it has none. */
export function answerOf(record: IdempotencyRecord, requestHash: string): StoredAnswer {
  if (record.requestHash !== requestHash) {
    throw errors.idempotencyConflict(record.key, { reason: "request_hash_mismatch" });
  }
  const code = storedErrorCode(record);
  if (
    code === "IDEMPOTENCY_IN_PROGRESS" &&
    Date.now() - record.createdAt.getTime() < CLAIM_RUNS_MS
  ) {
    throw errors.idempotencyInProgress(RETRY_AFTER_SECONDS);
  }
  if (code === "IDEMPOTENCY_IN_PROGRESS" || code === "SEND_OUTCOME_UNKNOWN") {
    throw errors.sendOutcomeUnknown();
  }
  return { status: record.responseStatus, body: record.responseBodyJson };
}

/**
 * Takes the key, or gives the stored answer of who had it first. Throws the
 * 409 or the 422 when there is no answer to give. The database decides between
 * two requests of the same instant, in one process or in several.
 */
export async function claimKey(claim: Claim): Promise<StoredAnswer | null> {
  if (await claimRecord(claim)) return null;
  const record = await findIdempotencyRecord(claim.appId, claim.key);
  // Freed between the two statements: the next request may take it.
  if (!record) throw errors.idempotencyInProgress(RETRY_AFTER_SECONDS);
  return answerOf(record, claim.requestHash);
}
