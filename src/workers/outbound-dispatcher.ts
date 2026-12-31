/**
 * Worker BullMQ — outbound-meta queue.
 *
 * Consome jobs enfileirados por POST /v1/messages/async e:
 *   1. Resolve sender + token (igual sync).
 *   2. Chama Meta send.
 *   3. Atualiza OutboundJob (sent ou failed): `src/modules/messages/job-end.ts`.
 *   4. Se callback_url: enfileira o callback (`outbound-callback.ts`).
 *   5. Errors retryable propagam → BullMQ retenta com backoff exponencial
 *      (até `attempts` configurado em queues.ts).
 *
 * BullMQ runs a job again after a retryable error, and also when the process
 * that had it died or lost its lock. The message still leaves once: every run
 * claims the same key in the database (`sendMessage`), and one that finds that
 * Meta may have the message ends the job as `SEND_OUTCOME_UNKNOWN`.
 *
 * Spawned via `pnpm worker:out` em produção. Em testes, exportamos a função
 * `processOutboundJob` para invocação direta.
 */

import { Worker, type Queue } from "bullmq";

import type { OutboundJob } from "@db/schema/index.js";

import { isAppError } from "@/lib/errors.js";
import { logger } from "@/lib/logger.js";
import { outboundJobsNotEnded, workerJobsTotal } from "@/lib/metrics.js";
import { createBullMQConnection, closeRedis } from "@/lib/redis.js";
import {
  closeQueues,
  getOutboundQueue,
  OUTBOUND_QUEUE,
  type OutboundJobPayload,
} from "@/lib/queues.js";
import { unsealOutboundJobSecrets } from "@/lib/job-seal.js";
import { installShutdownHandlers, registerShutdownHook } from "@/lib/shutdown.js";
import { startWorkerMetricsServer } from "@/lib/worker-metrics-server.js";
import { hashBody } from "@/modules/idempotency/service.js";
import {
  endJob,
  jobKey,
  queueCallback,
  recordEnd,
  unknownEnd,
} from "@/modules/messages/job-end.js";
import {
  beginJobRun,
  countJobsNotEnded,
  findOutboundJob,
  updateJobStatus,
} from "@/modules/messages/repository.js";
import type { SendMessageBody } from "@/modules/messages/schemas.js";
import { sendMessage } from "@/modules/messages/service.js";
import { startOutboundCallbackWorker } from "@/workers/outbound-callback.js";

const WORKER_NAME = "outbound-dispatcher";

/** What the queue knows of this run. */
export interface JobRun {
  /** No other run follows a failure of this one. */
  last: boolean;
  /** An earlier run was of a version that did not claim the job's key. */
  afterUnclaimed: boolean;
}

const RETRYABLE: ReadonlySet<string> = new Set([
  "META_UNAVAILABLE",
  "RATE_LIMITED",
  // Another run of this job has it: the next one reads how that ended.
  "IDEMPOTENCY_IN_PROGRESS",
]);

/**
 * One run of a job. Returning means that the job ended and its callback is
 * queued; throwing means that it did not, and BullMQ or the sweep comes back.
 */
export async function processOutboundJob(payload: OutboundJobPayload, run: JobRun): Promise<void> {
  const { app_id: appId, job_id: jobId } = payload;

  if (!(await beginJobRun(jobId))) {
    const ended = await findOutboundJob(appId, jobId);
    // It ended in a run that died before it could tell.
    if (ended) return queueCallback(payload, ended);
  }

  const job = run.afterUnclaimed
    ? await recordEnd(appId, jobId, unknownEnd())
    : await send(payload, run);
  if (job) await queueCallback(payload, job);
}

async function send(payload: OutboundJobPayload, run: JobRun): Promise<OutboundJob | null> {
  const { app_id: appId, job_id: jobId } = payload;

  // Fix A3 (audit 2026-06-02): decifra request_body a partir do envelope sealed
  // do payload. O encryption_context amarra ao { app_id, tenant_id, job_id }
  // deste job.
  const { request_body: requestBody } = await unsealOutboundJobSecrets(payload.sealed_secrets);

  // V1: `sendMessage` cria a sua própria linha (audit), com a key do job; a
  // linha do job é atualizada aqui.
  let providerMessageId: string;
  try {
    const { answer } = await sendMessage({
      tenantId: payload.tenant_id,
      claim: { appId, key: jobKey(jobId), requestHash: hashBody(requestBody) },
      body: requestBody as unknown as SendMessageBody,
    });
    providerMessageId = answer.provider_message_id;
  } catch (err) {
    const code = isAppError(err) ? err.code : "INTERNAL";
    const message = `${code}: ${err instanceof Error ? err.message : String(err)}`;
    if (code === "SEND_OUTCOME_UNKNOWN") {
      return recordEnd(appId, jobId, { status: "failed", error: message });
    }
    if (RETRYABLE.has(code) && !run.last) {
      await updateJobStatus(jobId, { status: "queued", lastError: message });
      // Re-throw para que BullMQ aplique backoff exponencial.
      throw err;
    }
    // Not sent by this run. Whether by another one, the job's key says.
    return endJob(appId, jobId, message);
  }
  return recordEnd(appId, jobId, { status: "sent", providerMessageId });
}

const SWEEP_EVERY_MS = 60_000;
const SHOULD_HAVE_ENDED_MS = 3_600_000;
let notEndedSeen = 0;

/**
 * Ends the jobs BullMQ gave up: the worker died more than once, or the last
 * run could not record the end. One that some run may still be sending waits
 * for the next round, and so does everything while the database is away.
 *
 * Jobs of an earlier version are not touched, only counted.
 */
export async function endAbandonedJobs(queue: Queue<OutboundJobPayload>): Promise<void> {
  for (const job of await queue.getFailed(0, -1)) {
    if (!job?.data.claims || job.data.ended) continue;
    const { app_id: appId, job_id: jobId } = job.data;
    try {
      const ended = await endJob(
        appId,
        jobId,
        `INTERNAL: the job was given up, ${job.failedReason}`,
      );
      if (ended) await queueCallback(job.data, ended);
      await job.updateData({ ...job.data, ended: true });
    } catch (err) {
      if (isAppError(err) && err.code === "IDEMPOTENCY_IN_PROGRESS") continue;
      logger().error({ err, job_id: jobId }, "abandoned job was not ended, will try again");
    }
  }

  const notEnded = await countJobsNotEnded(new Date(Date.now() - SHOULD_HAVE_ENDED_MS));
  outboundJobsNotEnded.set(notEnded);
  if (notEnded > 0 && notEnded !== notEndedSeen) {
    logger().warn({ jobs: notEnded }, "jobs that have not ended after an hour");
  }
  notEndedSeen = notEnded;
}

function startSweep(): () => void {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      await endAbandonedJobs(getOutboundQueue());
    } catch (err) {
      logger().error({ err }, "sweep of abandoned jobs failed");
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), SWEEP_EVERY_MS);
  registerShutdownHook("outbound-sweep", () => clearInterval(timer));
  return () => void sweep();
}

/**
 * Inicia o Worker (chamado por `pnpm worker:out`).
 */
export function startOutboundWorker(): Worker {
  const worker = new Worker<OutboundJobPayload>(
    OUTBOUND_QUEUE,
    async (job) => {
      const ranBefore = job.attemptsStarted > 1;
      const afterUnclaimed = ranBefore && !job.data.claims;
      // A job of the earlier version that never ran: from now on it claims.
      if (!job.data.claims && !ranBefore) await job.updateData({ ...job.data, claims: true });
      await processOutboundJob(job.data, {
        last: job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
        afterUnclaimed,
      });
    },
    {
      connection: createBullMQConnection(),
      concurrency: 10,
    },
  );

  const sweep = startSweep();
  worker.on("completed", () => {
    workerJobsTotal.inc({ worker: WORKER_NAME, outcome: "ok" });
  });
  worker.on("failed", (job, err) => {
    workerJobsTotal.inc({ worker: WORKER_NAME, outcome: "failed" });
    logger().error(
      { job_id: job?.id, err, attempts_made: job?.attemptsMade },
      "outbound job failed",
    );
    if (job?.finishedOn) sweep();
  });
  worker.on("error", (err) => {
    logger().error({ err }, "outbound worker error");
  });

  registerShutdownHook("outbound-worker", () => worker.close());

  return worker;
}

// Entry point quando rodado como script (`pnpm worker:out`).
const isMain =
  typeof process.argv[1] === "string" && /outbound-dispatcher\.(ts|js)$/.test(process.argv[1]);

if (isMain) {
  installShutdownHandlers();
  registerShutdownHook("redis", () => closeRedis());
  registerShutdownHook("queues", () => closeQueues());
  void startWorkerMetricsServer({ workerName: WORKER_NAME }).catch((err) => {
    logger().error({ err }, "failed to start worker metrics server");
  });
  startOutboundWorker();
  startOutboundCallbackWorker();
  logger().info("outbound dispatcher started");
}

// Re-export para testes.
export { OUTBOUND_QUEUE };
