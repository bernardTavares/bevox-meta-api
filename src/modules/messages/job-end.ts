/**
 * How a job of the queue ends, and who is told.
 *
 * A job ends once (`outbound_jobs.completed_at`), whoever finds out: the run
 * that sent it, its last run, or the sweep that looks after jobs whose worker
 * died (`src/workers/outbound-dispatcher.ts`). What it says is true:
 *
 *   sent                              Meta took the message
 *   failed, any other code            it was surely not sent, and never will be
 *   failed, SEND_OUTCOME_UNKNOWN      nobody knows
 *
 * The key of the job (`async:<id>`) decides. A run claims it before it calls
 * Meta, so whoever can take it knows that no run has the message, and by
 * taking it makes sure that none will.
 *
 * The callback is a job of its own, named after this one: the same end told
 * twice is one callback, and one the consumer refuses does not touch the job.
 */

import type { OutboundJob } from "@db/schema/index.js";

import { errors, isAppError } from "@/lib/errors.js";
import { outboundJobsEndedTotal } from "@/lib/metrics.js";
import {
  getOutboundCallbackQueue,
  type OutboundCallback,
  type OutboundJobPayload,
} from "@/lib/queues.js";
import { findIdempotencyRecord } from "@/modules/idempotency/repository.js";
import { answerOf, type Claim } from "@/modules/idempotency/service.js";

import { closeUnsentJob, findOutboundJob, updateJobStatus } from "./repository.js";

/** Derived from the job's id, so it is never a key of a consumer. */
export const jobKey = (jobId: string): string => `async:${jobId}`;

export type JobEnd =
  | { status: "sent"; providerMessageId: string }
  | { status: "failed"; error: string };

const isUnknown = (error: string | null): boolean =>
  error?.startsWith("SEND_OUTCOME_UNKNOWN") ?? false;

function count(job: OutboundJob): OutboundJob {
  const outcome = isUnknown(job.lastError) ? "unknown" : job.status;
  outboundJobsEndedTotal.inc({ outcome });
  return job;
}

/** Records an end that is known. Returns the job as it ended, maybe earlier; null when it is gone. */
export async function recordEnd(
  appId: string,
  jobId: string,
  end: JobEnd,
): Promise<OutboundJob | null> {
  const ended = await updateJobStatus(jobId, {
    status: end.status,
    providerMessageId: end.status === "sent" ? end.providerMessageId : null,
    lastError: end.status === "failed" ? end.error : null,
    completedAt: new Date(),
  });
  return ended ? count(ended) : findOutboundJob(appId, jobId);
}

export const unknownEnd = (): JobEnd => {
  const { code, message } = errors.sendOutcomeUnknown();
  return { status: "failed", error: `${code}: ${message}` };
};

/**
 * Ends a job that no run of its own will finish. `why` is what it says if it
 * was not sent. Throws `IDEMPOTENCY_IN_PROGRESS` while some run may still be
 * sending it: it has not ended yet.
 */
export async function endJob(
  appId: string,
  jobId: string,
  why: string,
): Promise<OutboundJob | null> {
  const now = await findOutboundJob(appId, jobId);
  if (!now || now.completedAt !== null) return now;

  const claim: Claim = { appId, key: jobKey(jobId), requestHash: "closed" };
  const closed = await closeUnsentJob(claim, jobId, why);
  if (closed.taken) return closed.job ? count(closed.job) : findOutboundJob(appId, jobId);

  const record = await findIdempotencyRecord(appId, claim.key);
  // Freed between the two statements: a run of this job is alive.
  if (!record) throw errors.idempotencyInProgress(1);
  try {
    const sent = answerOf(record, record.requestHash).body as { provider_message_id: string };
    return await recordEnd(appId, jobId, {
      status: "sent",
      providerMessageId: sent.provider_message_id,
    });
  } catch (err) {
    if (isAppError(err) && err.code === "SEND_OUTCOME_UNKNOWN") {
      return recordEnd(appId, jobId, unknownEnd());
    }
    throw err;
  }
}

function callbackOf(job: OutboundJob): OutboundCallback {
  const [, code = "INTERNAL", message = ""] = /^([A-Z_]+): (.*)$/s.exec(job.lastError ?? "") ?? [];
  return {
    job_id: job.id,
    status: job.status === "sent" ? "sent" : "failed",
    channel: job.channel,
    provider_message_id: job.providerMessageId,
    error: job.status === "sent" ? null : { code, message },
  };
}

/** Queues the callback of a job that ended. The same job again is no other callback. */
export async function queueCallback(payload: OutboundJobPayload, job: OutboundJob): Promise<void> {
  if (!payload.callback_url) return;
  await getOutboundCallbackQueue().add(
    "callback",
    {
      callback: callbackOf(job),
      callback_url: payload.callback_url,
      sealed_secrets: payload.sealed_secrets,
    },
    { jobId: job.id },
  );
}
