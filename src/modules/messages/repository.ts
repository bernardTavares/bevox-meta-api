/**
 * Repository de OutboundJob — persiste cada envio (sent ou failed).
 * Plaintext do payload NÃO entra aqui — só metadados redacted.
 */

import { and, count, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import { outboundJobs, type OutboundJob } from "@db/schema/index.js";

import { getDb } from "@/db/client.js";
import { uuidv7 } from "@/lib/uuid.js";
import { claimRecord, endClaim, type ClaimEnd } from "@/modules/idempotency/repository.js";

export interface CreateOutboundJobInput {
  id: string;
  tenantId: string;
  appId: string;
  idempotencyKey: string;
  channel: "whatsapp" | "instagram";
  payloadJson: Record<string, unknown>;
  status: "sent" | "failed";
  attempts: number;
  providerMessageId: string | null;
  lastError: string | null;
  completedAt: Date;
}

export async function insertQueuedJob(input: {
  tenantId: string;
  appId: string;
  idempotencyKey: string;
  channel: "whatsapp" | "instagram";
  payloadJson: Record<string, unknown>;
}): Promise<OutboundJob> {
  const fresh = {
    id: uuidv7(),
    tenantId: input.tenantId,
    channel: input.channel,
    payloadJson: input.payloadJson,
    status: "queued" as const,
    attempts: 0,
    providerMessageId: null,
    lastError: null,
    createdAt: sql`now()`,
    completedAt: null,
  };
  const [row] = await getDb()
    .insert(outboundJobs)
    .values({ appId: input.appId, idempotencyKey: input.idempotencyKey, ...fresh })
    // The caller holds the key: what is here is a try that did not send, or
    // one older than the key's window. The new job takes its place.
    .onConflictDoUpdate({
      target: [outboundJobs.appId, outboundJobs.idempotencyKey],
      set: fresh,
    })
    .returning();
  if (!row) throw new Error("outbound_job insert returned no row");
  return row;
}

export async function findOutboundJob(appId: string, jobId: string): Promise<OutboundJob | null> {
  const rows = await getDb()
    .select()
    .from(outboundJobs)
    .where(and(eq(outboundJobs.appId, appId), eq(outboundJobs.id, jobId)))
    .limit(1);
  return rows[0] ?? null;
}

/** Changes a job that has not ended. One that has does not change: null. */
export async function updateJobStatus(
  jobId: string,
  patch: {
    status: "queued" | "sending" | "sent" | "failed" | "expired";
    attempts?: number;
    providerMessageId?: string | null;
    lastError?: string | null;
    completedAt?: Date | null;
  },
): Promise<OutboundJob | null> {
  const setObj: Record<string, unknown> = { status: patch.status };
  if (patch.attempts !== undefined) setObj.attempts = patch.attempts;
  if (patch.providerMessageId !== undefined) setObj.providerMessageId = patch.providerMessageId;
  if (patch.lastError !== undefined) setObj.lastError = patch.lastError;
  if (patch.completedAt !== undefined) setObj.completedAt = patch.completedAt;
  const [row] = await getDb()
    .update(outboundJobs)
    .set(setObj)
    .where(and(eq(outboundJobs.id, jobId), isNull(outboundJobs.completedAt)))
    .returning();
  return row ?? null;
}

/** A run of the job begins. False when the job has ended, or is gone. */
export async function beginJobRun(jobId: string): Promise<boolean> {
  const rows = await getDb()
    .update(outboundJobs)
    .set({ status: "sending", attempts: sql`${outboundJobs.attempts} + 1` })
    .where(and(eq(outboundJobs.id, jobId), isNull(outboundJobs.completedAt)))
    .returning({ id: outboundJobs.id });
  return rows.length === 1;
}

/**
 * Takes the job's key and ends the job as not sent, both or neither. Not taken
 * when a run has the key: that run, or what it left, says how the job ends.
 */
export async function closeUnsentJob(
  claim: { appId: string; key: string; requestHash: string },
  jobId: string,
  error: string,
): Promise<{ taken: false } | { taken: true; job: OutboundJob | null }> {
  return getDb().transaction(async (tx) => {
    if (!(await claimRecord(claim, tx))) return { taken: false };
    const [job] = await tx
      .update(outboundJobs)
      .set({ status: "failed", lastError: error, completedAt: new Date() })
      .where(and(eq(outboundJobs.id, jobId), isNull(outboundJobs.completedAt)))
      .returning();
    return { taken: true, job: job ?? null };
  });
}

/** Jobs that should have ended long ago: no run of a job takes this long. */
export async function countJobsNotEnded(olderThan: Date): Promise<number> {
  const [row] = await getDb()
    .select({ n: count() })
    .from(outboundJobs)
    .where(
      and(
        inArray(outboundJobs.status, ["queued", "sending"]),
        lt(outboundJobs.createdAt, olderThan),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Records how a sending ended and settles its key, both or neither.
 *
 * The same key may come here more than once: after a refusal the key is free,
 * and the next try takes the place of the one before it, under an id of its
 * own. Until this commits the key stays claimed, which never sends again.
 */
export async function settleSend(input: CreateOutboundJobInput, end: ClaimEnd): Promise<void> {
  const row = {
    id: input.id,
    tenantId: input.tenantId,
    channel: input.channel,
    payloadJson: input.payloadJson,
    status: input.status,
    providerMessageId: input.providerMessageId,
    lastError: input.lastError,
    completedAt: input.completedAt,
  };
  await getDb().transaction(async (tx) => {
    await tx
      .insert(outboundJobs)
      .values({
        appId: input.appId,
        idempotencyKey: input.idempotencyKey,
        attempts: input.attempts,
        ...row,
      })
      .onConflictDoUpdate({
        target: [outboundJobs.appId, outboundJobs.idempotencyKey],
        set: {
          ...row,
          attempts: sql`${outboundJobs.attempts} + ${input.attempts}`,
          createdAt: sql`now()`,
        },
      });
    await endClaim({ appId: input.appId, key: input.idempotencyKey }, end, tx);
  });
}
