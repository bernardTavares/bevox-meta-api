/**
 * Repository de OutboundJob — persiste cada envio (sent ou failed).
 * Plaintext do payload NÃO entra aqui — só metadados redacted.
 */

import { and, eq, sql } from "drizzle-orm";

import { outboundJobs, type OutboundJob } from "@db/schema/index.js";

import { getDb } from "@/db/client.js";
import { uuidv7 } from "@/lib/uuid.js";
import { endClaim, type ClaimEnd } from "@/modules/idempotency/repository.js";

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
    .where(eq(outboundJobs.id, jobId))
    .returning();
  return row ?? null;
}

export async function incrementAttempts(jobId: string): Promise<void> {
  await getDb()
    .update(outboundJobs)
    .set({ attempts: sql`${outboundJobs.attempts} + 1` })
    .where(eq(outboundJobs.id, jobId));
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
