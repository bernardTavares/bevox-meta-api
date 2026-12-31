/**
 * Repository de idempotency_records.
 *
 * Encapsula queries Drizzle para isolar o plugin de idempotência da camada
 * de dados (facilita testes via mock).
 */

import { and, eq, sql } from "drizzle-orm";

import { idempotencyRecords, type IdempotencyRecord } from "@db/schema/index.js";

import { getDb, type Database } from "@/db/client.js";

export async function findIdempotencyRecord(
  appId: string,
  key: string,
): Promise<IdempotencyRecord | null> {
  const rows = await getDb()
    .select()
    .from(idempotencyRecords)
    .where(and(eq(idempotencyRecords.appId, appId), eq(idempotencyRecords.key, key)))
    .limit(1);
  return rows[0] ?? null;
}

export interface SaveIdempotencyInput {
  appId: string;
  key: string;
  requestHash: string;
  responseStatus: number;
  responseBodyJson: unknown;
  expiresAt: Date;
}

export async function saveIdempotencyRecord(input: SaveIdempotencyInput): Promise<void> {
  await getDb()
    .insert(idempotencyRecords)
    .values({
      appId: input.appId,
      key: input.key,
      requestHash: input.requestHash,
      responseStatus: input.responseStatus,
      responseBodyJson: input.responseBodyJson as Record<string, unknown>,
      expiresAt: input.expiresAt,
    })
    .onConflictDoNothing();
}

/** A connection or a transaction. */
export type Executor = Pick<Database, "insert" | "update" | "delete">;

/**
 * The status of a claim that has not ended well. Only answers from 200 to 299
 * are stored otherwise, so it marks the claims by itself.
 */
const CLAIM_STATUS = 409;

/**
 * How long a claim nobody settled is kept, and with it the promise not to send
 * again under its key: as long as the record of the sending itself
 * (`outbound_jobs`, thirty days). The clean-up removes it by `expires_at`.
 */
const UNSETTLED_KEPT = sql`now() + interval '30 days'`;

const claimBody = (code: "IDEMPOTENCY_IN_PROGRESS" | "SEND_OUTCOME_UNKNOWN", message: string) => ({
  error: { code, message },
});

/**
 * Records the key as in progress. True for exactly one caller: the primary key
 * decides. An expired record that the clean-up has not removed yet is replaced.
 */
export async function claimRecord(
  claim: { appId: string; key: string; requestHash: string },
  db: Executor = getDb(),
): Promise<boolean> {
  const fresh = {
    requestHash: claim.requestHash,
    responseStatus: CLAIM_STATUS,
    responseBodyJson: claimBody(
      "IDEMPOTENCY_IN_PROGRESS",
      "A request with this Idempotency-Key is still in progress",
    ),
    createdAt: sql`now()`,
    expiresAt: UNSETTLED_KEPT,
  };
  const rows = await db
    .insert(idempotencyRecords)
    .values({ appId: claim.appId, key: claim.key, ...fresh })
    .onConflictDoUpdate({
      target: [idempotencyRecords.appId, idempotencyRecords.key],
      set: fresh,
      setWhere: sql`${idempotencyRecords.expiresAt} <= now()`,
    })
    .returning({ key: idempotencyRecords.key });
  return rows.length === 1;
}

/** How a claim ended. */
export type ClaimEnd =
  | { kind: "completed"; status: number; body: object; ttlMs: number }
  /** Nobody knows whether the message was sent: the key never sends again. */
  | { kind: "unknown" }
  /** It was surely not sent: the key is free. */
  | { kind: "free" };

export async function endClaim(
  claim: { appId: string; key: string },
  end: ClaimEnd,
  db: Executor = getDb(),
): Promise<void> {
  const claimed = and(
    eq(idempotencyRecords.appId, claim.appId),
    eq(idempotencyRecords.key, claim.key),
    eq(idempotencyRecords.responseStatus, CLAIM_STATUS),
  );
  if (end.kind === "free") {
    await db.delete(idempotencyRecords).where(claimed);
    return;
  }
  await db
    .update(idempotencyRecords)
    .set(
      end.kind === "completed"
        ? {
            responseStatus: end.status,
            responseBodyJson: end.body,
            expiresAt: new Date(Date.now() + end.ttlMs),
          }
        : {
            responseBodyJson: claimBody(
              "SEND_OUTCOME_UNKNOWN",
              "The message may have been sent; it will not be sent again under this Idempotency-Key",
            ),
          },
    )
    .where(claimed);
}
