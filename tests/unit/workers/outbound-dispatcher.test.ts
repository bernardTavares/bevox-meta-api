/**
 * Unit tests — processOutboundJob e endAbandonedJobs
 * (src/workers/outbound-dispatcher.ts): how a job ends and what is told.
 *
 * O banco e a fila são mocks; `job-end.ts` e o seal são reais. O callback em si
 * está em outbound-callback.test.ts, e as mortes de processo em
 * tests/integration/job-end.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  DATABASE_URL: "postgresql://bevox:pwd@localhost:5432/test",
  REDIS_URL: "redis://localhost:6379",
  KMS_PROVIDER: "local",
  KMS_KEY_ID: "test-key",
  KMS_LOCAL_MASTER_KEY: Buffer.alloc(32, 0x42).toString("base64"),
  ADMIN_API_KEY: "test-admin-key-1234",
});

const APP_ID = "00000000-0000-7000-8000-000000000001";
const TENANT_ID = "00000000-0000-7000-8000-000000000002";
const JOB_ID = "00000000-0000-7000-8000-000000000003";

/** The job's row, and a repository that changes it as the real one does. */
const db = vi.hoisted(() => ({
  row: null as Record<string, any> | null,
  keyTaken: false,
  record: null as Record<string, unknown> | null,
}));
const repo = vi.hoisted(() => ({
  beginJobRun: vi.fn(async () => {
    if (!db.row || db.row.completedAt) return false;
    db.row = { ...db.row, status: "sending", attempts: db.row.attempts + 1 };
    return true;
  }),
  updateJobStatus: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
    if (!db.row || db.row.completedAt) return null;
    return (db.row = { ...db.row, ...patch });
  }),
  findOutboundJob: vi.fn(async () => db.row),
  closeUnsentJob: vi.fn(async (_claim: unknown, _id: string, error: string) => {
    if (db.keyTaken) return { taken: false };
    db.keyTaken = true;
    if (!db.row || db.row.completedAt) return { taken: true, job: null };
    db.row = { ...db.row, status: "failed", lastError: error, completedAt: new Date() };
    return { taken: true, job: db.row };
  }),
  countJobsNotEnded: vi.fn(async () => 0),
}));
vi.mock("@/modules/messages/repository.js", () => repo);
vi.mock("@/modules/idempotency/repository.js", () => ({
  findIdempotencyRecord: async () => db.record,
  claimRecord: vi.fn(),
}));

const service = vi.hoisted(() => ({
  sendMessage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock("@/modules/messages/service.js", () => service);

const callbacks = vi.hoisted(() => ({
  add: vi.fn<(name: string, data: any, opts: { jobId: string }) => Promise<void>>(async () => {}),
}));
vi.mock("@/lib/queues.js", () => ({
  OUTBOUND_QUEUE: "outbound-meta",
  OUTBOUND_CALLBACK_QUEUE: "outbound-callback",
  getOutboundCallbackQueue: () => callbacks,
  getOutboundQueue: () => ({}),
  closeQueues: async () => {},
}));
vi.mock("@/lib/redis.js", () => ({
  closeRedis: async () => {},
  createBullMQConnection: () => ({ quit: async () => "OK" }),
}));

const { errors } = await import("@/lib/errors.js");
const { sealOutboundJobSecrets } = await import("@/lib/job-seal.js");
const { outboundJobsEndedTotal, outboundJobsNotEnded, __resetMetricsForTests } =
  await import("@/lib/metrics.js");
const { endAbandonedJobs, processOutboundJob } = await import("@/workers/outbound-dispatcher.js");

const BODY = { to: "5500000000001", type: "text", content: { body: "hello" } };
const RUN = { last: false, afterUnclaimed: false };
const LAST = { last: true, afterUnclaimed: false };

async function payload(over: Record<string, unknown> = {}) {
  return {
    job_id: JOB_ID,
    app_id: APP_ID,
    tenant_id: TENANT_ID,
    idempotency_key: "idem-key-1",
    channel: "whatsapp" as const,
    sealed_secrets: await sealOutboundJobSecrets({
      appId: APP_ID,
      tenantId: TENANT_ID,
      jobId: JOB_ID,
      secrets: { request_body: BODY, callback_secret: "shared-secret" },
    }),
    callback_url: "https://app.example.com/cb",
    claims: true,
    ...over,
  };
}

const sent = { answer: { provider_message_id: "wamid.AAA", status: "sent" }, replayed: false };
const told = () => callbacks.add.mock.calls.map(([, data]) => data.callback);
const endedAs = async () =>
  (await outboundJobsEndedTotal.get()).values
    .filter((one) => one.value > 0)
    .map((one) => [one.labels.outcome, one.value]);

beforeEach(() => {
  db.row = {
    id: JOB_ID,
    channel: "whatsapp",
    status: "queued",
    attempts: 0,
    providerMessageId: null,
    lastError: null,
    completedAt: null,
  };
  db.keyTaken = false;
  db.record = null;
  __resetMetricsForTests();
});

afterEach(() => {
  vi.clearAllMocks();
  service.sendMessage.mockReset();
});

describe("a run that ends the job", () => {
  it("sent: recorded, told and counted once", async () => {
    service.sendMessage.mockResolvedValueOnce(sent);
    const job = await payload();
    await processOutboundJob(job, RUN);

    expect(service.sendMessage).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      claim: {
        appId: APP_ID,
        key: `async:${JOB_ID}`,
        requestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      body: BODY,
    });
    expect(db.row).toMatchObject({
      status: "sent",
      attempts: 1,
      providerMessageId: "wamid.AAA",
      completedAt: expect.any(Date),
    });
    expect(callbacks.add).toHaveBeenCalledExactlyOnceWith(
      "callback",
      {
        callback: {
          job_id: JOB_ID,
          status: "sent",
          channel: "whatsapp",
          provider_message_id: "wamid.AAA",
          error: null,
        },
        callback_url: "https://app.example.com/cb",
        sealed_secrets: job.sealed_secrets,
      },
      { jobId: JOB_ID },
    );
    expect(await endedAs()).toEqual([["sent", 1]]);
  });

  it("no callback_url: nobody is told", async () => {
    service.sendMessage.mockResolvedValueOnce(sent);
    await processOutboundJob(await payload({ callback_url: undefined }), RUN);
    expect(db.row!.status).toBe("sent");
    expect(callbacks.add).not.toHaveBeenCalled();
  });

  it.each([
    ["META_REJECTED", errors.metaRejected("invalid template"), "invalid template"],
    ["INVALID_INPUT", errors.invalidInput("wrong"), "wrong"],
    ["INTERNAL", new Error("kaboom"), "kaboom"],
  ])("%s: failed, and its key is taken so that no run sends it", async (code, err, message) => {
    service.sendMessage.mockRejectedValueOnce(err);
    await processOutboundJob(await payload(), RUN);
    expect(db.row).toMatchObject({ status: "failed", lastError: `${code}: ${message}` });
    expect(db.keyTaken).toBe(true);
    expect(told()).toEqual([
      expect.objectContaining({ status: "failed", error: { code, message } }),
    ]);
    expect(await endedAs()).toEqual([["failed", 1]]);
  });

  it("SEND_OUTCOME_UNKNOWN: said with its code, and counted apart", async () => {
    service.sendMessage.mockRejectedValueOnce(errors.sendOutcomeUnknown());
    await processOutboundJob(await payload(), RUN);
    expect(db.row!.lastError).toMatch(/^SEND_OUTCOME_UNKNOWN: /);
    expect(told()[0].error.code).toBe("SEND_OUTCOME_UNKNOWN");
    expect(await endedAs()).toEqual([["unknown", 1]]);
  });
});

describe("a failure that may pass", () => {
  const passing = [
    ["META_UNAVAILABLE", errors.metaUnavailable()],
    ["RATE_LIMITED", errors.rateLimited(1, "app")],
    ["IDEMPOTENCY_IN_PROGRESS", errors.idempotencyInProgress(2)],
  ] as const;

  it.each(passing)("%s, with runs left: queued, nobody told", async (code, err) => {
    service.sendMessage.mockRejectedValueOnce(err);
    await expect(processOutboundJob(await payload(), RUN)).rejects.toBe(err);
    expect(db.row).toMatchObject({ status: "queued", completedAt: null });
    expect(db.row!.lastError).toMatch(new RegExp(`^${code}: `));
    expect(callbacks.add).not.toHaveBeenCalled();
  });

  it("META_UNAVAILABLE in the last run: failed and told", async () => {
    service.sendMessage.mockRejectedValueOnce(errors.metaUnavailable());
    await processOutboundJob(await payload(), LAST);
    expect(db.row!.status).toBe("failed");
    expect(told()[0].error.code).toBe("META_UNAVAILABLE");
  });

  it("the last run finds another one sending: not ended, and not said to have failed", async () => {
    service.sendMessage.mockRejectedValueOnce(errors.idempotencyInProgress(2));
    db.keyTaken = true;
    db.record = {
      requestHash: "h",
      responseStatus: 409,
      responseBodyJson: { error: { code: "IDEMPOTENCY_IN_PROGRESS" } },
      createdAt: new Date(),
    };
    await expect(processOutboundJob(await payload(), LAST)).rejects.toMatchObject({
      code: "IDEMPOTENCY_IN_PROGRESS",
    });
    expect(db.row!.completedAt).toBeNull();
    expect(callbacks.add).not.toHaveBeenCalled();
  });
});

describe("a run of a job that had other runs", () => {
  it("already ended: not sent again, and told under the same name", async () => {
    db.row = { ...db.row, status: "sent", providerMessageId: "wamid.B", completedAt: new Date() };
    await processOutboundJob(await payload(), RUN);
    expect(service.sendMessage).not.toHaveBeenCalled();
    expect(told()[0]).toMatchObject({ status: "sent", provider_message_id: "wamid.B" });
    expect(callbacks.add.mock.calls[0]![2]).toEqual({ jobId: JOB_ID });
    expect(await endedAs()).toEqual([]);
  });

  it("sent, and the database refuses the end: thrown, never said to have failed", async () => {
    service.sendMessage.mockResolvedValueOnce(sent);
    repo.updateJobStatus.mockRejectedValueOnce(new Error("database away"));
    await expect(processOutboundJob(await payload(), LAST)).rejects.toThrow("database away");
    expect(db.row!.completedAt).toBeNull();
    expect(repo.closeUnsentJob).not.toHaveBeenCalled();
  });

  it("ran under the version that did not claim: nobody knows, and it is not sent", async () => {
    await processOutboundJob(await payload(), { last: false, afterUnclaimed: true });
    expect(service.sendMessage).not.toHaveBeenCalled();
    expect(told()[0].error.code).toBe("SEND_OUTCOME_UNKNOWN");
  });
});

describe("endAbandonedJobs", () => {
  const abandoned = async (over: Record<string, unknown> = {}) => {
    const data = await payload(over);
    return {
      data,
      failedReason: "job stalled more than allowable limit",
      updateData: vi.fn(async () => {}),
    };
  };
  const sweep = (...jobs: unknown[]) =>
    endAbandonedJobs({ getFailed: async () => jobs } as unknown as Parameters<
      typeof endAbandonedJobs
    >[0]);
  const record = (code: string, ageMs: number) => ({
    requestHash: "h",
    responseStatus: 409,
    responseBodyJson: { error: { code } },
    createdAt: new Date(Date.now() - ageMs),
  });

  it("no run had its key: failed, told, and not looked at again", async () => {
    const job = await abandoned();
    await sweep(job);
    expect(told()[0]).toMatchObject({ status: "failed", error: { code: "INTERNAL" } });
    expect(job.updateData).toHaveBeenCalledWith({ ...job.data, ended: true });
  });

  it.each([
    ["a run may still be sending", record("IDEMPOTENCY_IN_PROGRESS", 1_000), null],
    ["the run died with it", record("IDEMPOTENCY_IN_PROGRESS", 60_000), "SEND_OUTCOME_UNKNOWN"],
    ["the run did not know", record("SEND_OUTCOME_UNKNOWN", 0), "SEND_OUTCOME_UNKNOWN"],
  ])("%s", async (_name, kept, code) => {
    db.keyTaken = true;
    db.record = kept;
    const job = await abandoned();
    await sweep(job);
    expect(told().map((one) => one.error.code)).toEqual(code ? [code] : []);
    expect(job.updateData).toHaveBeenCalledTimes(code ? 1 : 0);
  });

  it("the run had sent it: sent", async () => {
    db.keyTaken = true;
    db.record = {
      requestHash: "h",
      responseStatus: 200,
      responseBodyJson: { provider_message_id: "wamid.C" },
      createdAt: new Date(),
    };
    await sweep(await abandoned());
    expect(told()[0]).toMatchObject({ status: "sent", provider_message_id: "wamid.C" });
  });

  it("leaves alone what it has ended and what is of the version before", async () => {
    await sweep(await abandoned({ ended: true }), await abandoned({ claims: undefined }));
    expect(db.row!.completedAt).toBeNull();
    expect(callbacks.add).not.toHaveBeenCalled();
  });

  it("one that fails does not stop the others", async () => {
    callbacks.add.mockRejectedValueOnce(new Error("redis away"));
    const [first, second] = [await abandoned(), await abandoned()];
    await sweep(first, second);
    expect(first.updateData).not.toHaveBeenCalled();
    expect(second.updateData).toHaveBeenCalled();
  });

  it("counts the jobs that should have ended", async () => {
    repo.countJobsNotEnded.mockResolvedValueOnce(3);
    await sweep();
    expect((await outboundJobsNotEnded.get()).values[0]!.value).toBe(3);
  });
});
