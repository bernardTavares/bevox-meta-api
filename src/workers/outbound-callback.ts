/**
 * Worker BullMQ — outbound-callback queue: tells the consumer how a job ended.
 *
 * It runs in the process of `outbound-dispatcher`. A callback the consumer
 * does not take (no answer, or one that is not 2xx) is told again, with the
 * same body, up to the attempts of the queue. One whose answer is lost is told
 * again too, so a consumer recognises it by `job_id`. After the last attempt
 * it is given up, and the end of the job is still in `GET /v1/jobs/:id`.
 */

import { createHmac } from "node:crypto";

import { Worker } from "bullmq";
import { request } from "undici";

import { unsealOutboundJobSecrets } from "@/lib/job-seal.js";
import { logger } from "@/lib/logger.js";
import { outboundCallbackTotal } from "@/lib/metrics.js";
import { OUTBOUND_CALLBACK_QUEUE, type OutboundCallbackPayload } from "@/lib/queues.js";
import { createBullMQConnection } from "@/lib/redis.js";
import { registerShutdownHook } from "@/lib/shutdown.js";

const TIMEOUT_MS = 5_000;

export async function deliverCallback(payload: OutboundCallbackPayload): Promise<void> {
  const { callback_secret: secret } = await unsealOutboundJobSecrets(payload.sealed_secrets);
  const body = JSON.stringify(payload.callback);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret) {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    headers["x-bevox-signature-256"] = `sha256=${sig}`;
  }
  const res = await request(payload.callback_url, {
    method: "POST",
    headers,
    body,
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
  });
  await res.body.dump();
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`callback answered HTTP ${res.statusCode}`);
  }
}

export function startOutboundCallbackWorker(): Worker {
  const worker = new Worker<OutboundCallbackPayload>(
    OUTBOUND_CALLBACK_QUEUE,
    async (job) => {
      await deliverCallback(job.data);
    },
    { connection: createBullMQConnection(), concurrency: 10 },
  );

  // The series exists from the start, so the alert sees the first one.
  outboundCallbackTotal.inc({ outcome: "given_up" }, 0);
  worker.on("completed", () => {
    outboundCallbackTotal.inc({ outcome: "delivered" });
  });
  worker.on("failed", (job, err) => {
    const givenUp = job?.finishedOn !== undefined;
    outboundCallbackTotal.inc({ outcome: givenUp ? "given_up" : "failed" });
    logger().warn(
      { job_id: job?.id, err, attempts_made: job?.attemptsMade },
      givenUp ? "callback given up" : "callback not taken, will be told again",
    );
  });
  worker.on("error", (err) => {
    logger().error({ err }, "outbound callback worker error");
  });

  registerShutdownHook("outbound-callback-worker", () => worker.close());
  return worker;
}
