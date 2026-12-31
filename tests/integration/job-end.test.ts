/**
 * Every job of the queue ends: a final state that is true, and its callback.
 * "failed" alone says that the customer surely did not receive the message;
 * where nobody knows, the code is SEND_OUTCOME_UNKNOWN.
 *
 * The real gateway and its worker, killed where it matters. Some cases change
 * what the queue keeps of a job, to begin near its end instead of waiting.
 *
 * Runs with `pnpm test:integration` (needs Docker).
 */

import type { ChildProcess } from "node:child_process";

import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import {
  CallbackReceiver,
  kill,
  TestGateway,
  until,
  wait,
  type GatewayProcess,
} from "./support/gateway.js";

const LATE = { lateMs: 15_000 };
const ASYNC = "/v1/messages/async";

const gateway = new TestGateway();
const { meta } = gateway;
const consumer = new CallbackReceiver();
let api!: GatewayProcess;
let workers: ChildProcess[] = [];

beforeAll(async () => {
  await Promise.all([gateway.start(), consumer.start()]);
  api = await gateway.api();
}, 180_000);

afterEach(async () => {
  await Promise.all(workers.filter((one) => one.signalCode === null).map(kill));
  workers = [];
  consumer.answers = [];
});

afterAll(async () => {
  consumer.stop();
  await gateway.stop();
}, 60_000);

async function worker(env: NodeJS.ProcessEnv = {}) {
  const started = await gateway.worker(env);
  workers.push(started.child);
  return started;
}

/** Queues a message; the worker is started after, so the job can be changed first. */
async function queued(name: string): Promise<string> {
  const res = await gateway.send(api, name, name, ASYNC, { callback_url: consumer.url });
  expect(res.status).toBe(202);
  return res.body.job_id as string;
}

async function endOf(id: string, forMs: number) {
  let now: Record<string, unknown> = {};
  await until(async () => {
    now = await gateway.get(api, `/v1/jobs/${id}`);
    return now.completed_at !== null;
  }, forMs);
  await until(() => consumer.of(id).length > 0, 15_000);
  return now as { status: string; error: string | null };
}

/** The end is told once, and is the one that was recorded. */
async function toldOnce(id: string, status: string, code: string | null) {
  await wait(1_500);
  const told = consumer.of(id);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({ status });
  expect(told[0]!.error?.code ?? null).toBe(code);
}

it("Meta out of reach in every run: failed, because nothing was sent", async () => {
  const id = await queued("used-up");
  await gateway.setJob(id, { attempts: 2 });
  await meta.stop();
  try {
    await worker();
    expect(await endOf(id, 40_000)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^META_UNAVAILABLE: /),
    });
  } finally {
    await meta.start();
  }
  await toldOnce(id, "failed", "META_UNAVAILABLE");
  expect(meta.copies("used-up")).toBe(0);
}, 90_000);

it("the worker dies in its last run while Meta has the message: nobody knows", async () => {
  meta.plan("last-run", LATE, "ok");
  const id = await queued("last-run");
  await gateway.setJob(id, { attempts: 1 });
  const arrived = meta.arrival("last-run");
  const first = await worker();
  await arrived;
  await kill(first.child);
  await worker();
  expect((await endOf(id, 170_000)).error).toMatch(/^SEND_OUTCOME_UNKNOWN/);
  await toldOnce(id, "failed", "SEND_OUTCOME_UNKNOWN");
  expect(meta.copies("last-run")).toBe(1);
}, 240_000);

it("stalled too often, and Meta was never called: failed, and it never leaves later", async () => {
  const id = await queued("stalled-before");
  await gateway.setJob(id, { stalled: 1 });
  const lock = await gateway.db.connect();
  await lock.query("BEGIN; LOCK TABLE waba_tokens IN ACCESS EXCLUSIVE MODE");
  const first = await worker();
  await until(async () => (await gateway.get(api, `/v1/jobs/${id}`)).status === "sending", 20_000);
  await wait(500);
  await kill(first.child);
  await lock.query("ROLLBACK");
  lock.release();
  await worker();
  const end = await endOf(id, 170_000);
  expect(end.status).toBe("failed");
  expect(end.error).not.toContain("SEND_OUTCOME_UNKNOWN");
  await toldOnce(id, "failed", "INTERNAL");
  expect(meta.copies("stalled-before")).toBe(0);
}, 240_000);

it("stalled too often, and Meta had the message: nobody knows", async () => {
  meta.plan("stalled-during", LATE, "ok");
  const id = await queued("stalled-during");
  await gateway.setJob(id, { stalled: 1 });
  const arrived = meta.arrival("stalled-during");
  const first = await worker();
  await arrived;
  await kill(first.child);
  await worker();
  expect((await endOf(id, 200_000)).error).toMatch(/^SEND_OUTCOME_UNKNOWN/);
  await toldOnce(id, "failed", "SEND_OUTCOME_UNKNOWN");
  expect(meta.copies("stalled-during")).toBe(1);
}, 260_000);

it("the end cannot be recorded in the last run: it is, once the database takes it", async () => {
  const id = await queued("unrecorded-end");
  await gateway.setJob(id, { attempts: 1 });
  await gateway.refusing(
    "outbound_jobs",
    "completed_at IS NULL OR idempotency_key LIKE 'async:%'",
    async () => {
      await worker();
      await until(() => meta.copies("unrecorded-end") === 1, 20_000);
      await wait(2_000);
      expect(consumer.of(id)).toHaveLength(0);
      const kept = await gateway.queueDump();
      expect(kept).toContain("Database error in update outbound_jobs: 23514");
      expect(kept).not.toContain("5500000000001");
    },
  );
  expect(await endOf(id, 100_000)).toMatchObject({ status: "sent", error: null });
  await toldOnce(id, "sent", null);
  expect(meta.copies("unrecorded-end")).toBe(1);
}, 160_000);

it("the consumer refuses the callback: told again until it takes it, and the job is as it was", async () => {
  consumer.answers = [500, 503];
  const id = await queued("callback-refused");
  await worker();
  const end = await endOf(id, 20_000);
  expect(end).toMatchObject({ status: "sent" });
  await until(() => consumer.of(id).length === 3, 40_000);
  await wait(3_000);
  const told = consumer.of(id);
  expect(told).toHaveLength(3);
  expect(new Set(told.map((one) => JSON.stringify(one))).size).toBe(1);
  expect(await gateway.get(api, `/v1/jobs/${id}`)).toMatchObject({ status: "sent" });
  expect(meta.copies("callback-refused")).toBe(1);
}, 90_000);

it("jobs of the version before: one that had run is not run again, and the abandoned are left alone", async () => {
  const ran = await queued("old-ran");
  await gateway.setJob(ran, { started: 1, data: { claims: undefined } });
  const { rows } = await gateway.db.query(
    `INSERT INTO outbound_jobs (id, tenant_id, app_id, idempotency_key, channel, payload_json, created_at)
     SELECT gen_random_uuid(), tenant_id, app_id, 'old-abandoned', channel, '{}', now() - interval '2 days'
       FROM outbound_jobs WHERE id = $1 RETURNING id`,
    [ran],
  );
  const { output } = await worker();
  expect((await endOf(ran, 20_000)).error).toMatch(/^SEND_OUTCOME_UNKNOWN/);
  expect(meta.copies("old-ran")).toBe(0);
  await until(() => output().includes("jobs that have not ended"), 20_000);
  const left = await gateway.db.query(
    "SELECT status, completed_at FROM outbound_jobs WHERE id = $1",
    [rows[0].id],
  );
  expect(left.rows).toEqual([{ status: "queued", completed_at: null }]);
}, 60_000);
