/**
 * One Idempotency-Key delivers one message at most, whatever Meta's answer
 * and whatever happens to the process. Everything here is the real gateway:
 * its processes, its Postgres and its Redis. Only Meta is a stand-in, which
 * counts what the customer receives.
 *
 * Runs with `pnpm test:integration` (needs Docker).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { kill, TestGateway, until, wait, type GatewayProcess } from "./support/gateway.js";

const HOUR_MS = 3_600_000;
/** Told apart from the keys, to look for it in what the processes wrote. */
const WORDS = "words only the customer reads";
const LATE = { lateMs: 15_000 };

const gateway = new TestGateway();
const { meta } = gateway;
let one!: GatewayProcess;
let two!: GatewayProcess;

beforeAll(async () => {
  await gateway.start();
  [one, two] = await Promise.all([gateway.api(), gateway.api()]);
}, 180_000);

afterAll(async () => {
  await gateway.stop();
}, 60_000);

describe("the same key again, after each end of the first request", () => {
  it("finished well: the stored answer, marked as a replay", async () => {
    const first = await gateway.send(one, "well", WORDS);
    const again = await gateway.send(two, "well", WORDS);
    expect(first).toMatchObject({ status: 200, replay: false });
    expect(again).toMatchObject({ status: 200, replay: true, body: first.body });
    expect(meta.copies(WORDS)).toBe(1);
  });

  it.each([
    ["the connection breaks before the answer", "lose"],
    ["the answer breaks in the middle", "cut"],
    ["Meta answers 500 after taking it", { status: 500, code: 131000, took: true }],
    ["Meta answers 503 after taking it", { status: 503, code: 2, took: true }],
    ["a 400 that Meta calls a possible server error", { status: 400, code: 1, took: true }],
    ["a 4xx that is not Meta's own refusal", { status: 408, html: true, took: true }],
  ] as const)("%s: never sent again, and says so every time", async (name, behaviour) => {
    meta.plan(name, behaviour, "ok");
    const key = `unknown-${name.replace(/[^a-z0-9]/gi, "-")}`;
    const first = await gateway.send(one, key, name);
    expect(first).toMatchObject({ status: 409, code: "SEND_OUTCOME_UNKNOWN", replay: false });
    for (const process of [one, two, one]) {
      expect(await gateway.send(process, key, name)).toMatchObject({
        status: 409,
        code: "SEND_OUTCOME_UNKNOWN",
      });
    }
    expect(meta.copies(name)).toBe(1);
  });

  it("Meta answers too late: in progress while it runs, unknown after", async () => {
    meta.plan("late", LATE, "ok");
    const first = gateway.send(one, "late", "late");
    await meta.arrival("late");
    const during = await gateway.send(two, "late", "late");
    expect(during).toMatchObject({ status: 409, code: "IDEMPOTENCY_IN_PROGRESS" });
    expect(Number(during.retryAfter)).toBeGreaterThan(0);
    expect(await first).toMatchObject({ status: 409, code: "SEND_OUTCOME_UNKNOWN" });
    expect(await gateway.send(two, "late", "late")).toMatchObject({
      status: 409,
      code: "SEND_OUTCOME_UNKNOWN",
    });
    expect(meta.copies("late")).toBe(1);
  });

  it.each([
    ["refused", { status: 400, code: 131009 }],
    ["rate-limited", { status: 429, code: 130429 }],
  ] as const)("%s by Meta: the same key may send, once", async (name, behaviour) => {
    meta.plan(name, behaviour, "ok");
    expect(await gateway.send(one, name, name)).toMatchObject({
      status: 422,
      code: "META_REJECTED",
    });
    const second = await gateway.send(two, name, name);
    expect(second).toMatchObject({ status: 200, replay: false });
    expect(await gateway.send(one, name, name)).toMatchObject({
      status: 200,
      replay: true,
      body: second.body,
    });
    expect(meta.copies(name)).toBe(1);
  });

  it("Meta cannot be reached: the same key may send, once", async () => {
    await meta.stop();
    try {
      expect(await gateway.send(one, "down", "down")).toMatchObject({
        status: 502,
        code: "META_UNAVAILABLE",
      });
    } finally {
      await meta.start();
    }
    expect(await gateway.send(one, "down", "down")).toMatchObject({ status: 200, replay: false });
    expect(await gateway.send(two, "down", "down")).toMatchObject({ status: 200, replay: true });
    expect(meta.copies("down")).toBe(1);
  });

  it("another body under the key is the 422 of always, in every state", async () => {
    meta.plan("other-late", LATE);
    const running = gateway.send(one, "other-late", "other-late");
    await meta.arrival("other-late");
    const refused = { status: 422, code: "IDEMPOTENCY_CONFLICT" };
    expect(await gateway.send(two, "other-late", "other")).toMatchObject(refused);
    await running;
    expect(await gateway.send(two, "other-late", "other")).toMatchObject(refused);
    expect(await gateway.send(two, "well", "other")).toMatchObject(refused);
    expect(meta.copies("other")).toBe(0);
  });
});

it("twenty equal requests at once, on two processes, send one message", async () => {
  meta.plan("together", { lateMs: 300 });
  const answers = await Promise.all(
    Array.from({ length: 20 }, (_, i) => gateway.send(i % 2 ? one : two, "together", "together")),
  );
  expect(meta.copies("together")).toBe(1);
  expect(answers.filter((a) => a.status === 200 && !a.replay)).toHaveLength(1);
  for (const other of answers.filter((a) => a.status !== 200)) {
    expect(other).toMatchObject({ status: 409, code: "IDEMPOTENCY_IN_PROGRESS" });
  }
});

describe("the process is killed", () => {
  it("before the key is recorded: the same key sends", async () => {
    const doomed = await gateway.api();
    const lock = await gateway.db.connect();
    await lock.query("BEGIN; LOCK TABLE waba_tokens IN ACCESS EXCLUSIVE MODE");
    const lost = gateway.send(doomed, "kill-before", "kill-before").catch(() => "no answer");
    await wait(1_000);
    await kill(doomed.child);
    await lock.query("ROLLBACK");
    lock.release();
    expect(await lost).toBe("no answer");
    expect(await gateway.send(one, "kill-before", "kill-before")).toMatchObject({ status: 200 });
    expect(meta.copies("kill-before")).toBe(1);
  });

  it("while Meta has it: in progress for a while, then unknown, never free", async () => {
    meta.plan("kill-during", LATE, "ok");
    const doomed = await gateway.api();
    const lost = gateway.send(doomed, "kill-during", "kill-during").catch(() => "no answer");
    await meta.arrival("kill-during");
    await kill(doomed.child);
    expect(await lost).toBe("no answer");
    expect(await gateway.send(one, "kill-during", "kill-during")).toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_IN_PROGRESS",
    });
    await gateway.age("kill-during", 60_000);
    expect(await gateway.send(one, "kill-during", "kill-during")).toMatchObject({
      status: 409,
      code: "SEND_OUTCOME_UNKNOWN",
    });
    expect(meta.copies("kill-during")).toBe(1);
  });

  it("after Meta's answer and before it is recorded: unknown, never free", async () => {
    const doomed = await gateway.api();
    const lock = await gateway.db.connect();
    await lock.query("BEGIN; LOCK TABLE outbound_jobs IN ACCESS EXCLUSIVE MODE");
    const lost = gateway.send(doomed, "kill-after", "kill-after").catch(() => "no answer");
    await meta.arrival("kill-after");
    await wait(500);
    await kill(doomed.child);
    await lock.query("ROLLBACK");
    lock.release();
    expect(await lost).toBe("no answer");
    await gateway.age("kill-after", 60_000);
    expect(await gateway.send(one, "kill-after", "kill-after")).toMatchObject({
      status: 409,
      code: "SEND_OUTCOME_UNKNOWN",
    });
    expect(meta.copies("kill-after")).toBe(1);
  });
});

it("Meta took it and the database refuses the record: said to be sent, never sent again", async () => {
  await gateway.db.query("ALTER TABLE outbound_jobs ADD CONSTRAINT refuse CHECK (false) NOT VALID");
  try {
    expect(await gateway.send(one, "unrecorded", WORDS + " 2")).toMatchObject({
      status: 200,
      body: { status: "sent" },
    });
  } finally {
    await gateway.db.query("ALTER TABLE outbound_jobs DROP CONSTRAINT refuse");
  }
  await gateway.age("unrecorded", 60_000);
  expect(await gateway.send(one, "unrecorded", WORDS + " 2")).toMatchObject({
    code: "SEND_OUTCOME_UNKNOWN",
  });
  expect(meta.copies(WORDS + " 2")).toBe(1);
});

describe("how long a key is kept, with the clean-up running", () => {
  const cleanUp = async () => {
    const { cleanExpiredIdempotency } = await import("@/modules/cleanup/repository.js");
    await cleanExpiredIdempotency(new Date());
  };

  it("one that ended well is forgotten after a day, as before, and may send again", async () => {
    await gateway.send(one, "day", "day");
    await gateway.age("day", 25 * HOUR_MS);
    await cleanUp();
    expect(await gateway.send(one, "day", "day")).toMatchObject({ status: 200, replay: false });
    expect(meta.copies("day")).toBe(2);
  });

  it("an unknown one is kept for thirty days", async () => {
    meta.plan("month", "lose", "ok");
    await gateway.send(one, "month", "month");
    await gateway.age("month", 29 * 24 * HOUR_MS);
    await cleanUp();
    expect(await gateway.send(one, "month", "month")).toMatchObject({
      code: "SEND_OUTCOME_UNKNOWN",
    });
    expect(meta.copies("month")).toBe(1);
    await gateway.age("month", 2 * 24 * HOUR_MS);
    await cleanUp();
    expect(await gateway.send(one, "month", "month")).toMatchObject({ status: 200 });
  });
});

describe("the queue", () => {
  const job = async (key: string, text: string): Promise<string> => {
    const accepted = await gateway.send(one, key, text, "/v1/messages/async");
    expect(accepted).toMatchObject({ status: 202, body: { status: "queued" } });
    return accepted.body.job_id as string;
  };
  const ended = async (id: string, forMs: number) => {
    let now: Record<string, unknown> = {};
    await until(async () => {
      now = await gateway.get(one, `/v1/jobs/${id}`);
      return now.status === "sent" || now.status === "failed";
    }, forMs);
    return now;
  };

  it("ten equal requests at once queue one job; the key replays it", async () => {
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        gateway.send(i % 2 ? one : two, "queued", "queued", "/v1/messages/async"),
      ),
    );
    for (const other of answers.filter((a) => a.status !== 202)) {
      expect(other).toMatchObject({ status: 409, code: "IDEMPOTENCY_IN_PROGRESS" });
    }
    const again = await gateway.send(one, "queued", "queued", "/v1/messages/async");
    expect(again).toMatchObject({ status: 202, replay: true });
    expect(new Set([...answers, again].flatMap((a) => a.body.job_id ?? [])).size).toBe(1);
  });

  it("the worker does not repeat what Meta may have taken, and repeats what it did not", async () => {
    const worker = await gateway.worker();
    meta.plan("job-lost", "lose", "ok");
    const lost = await ended(await job("job-lost", "job-lost"), 30_000);
    expect(lost.status).toBe("failed");
    expect(lost.error).toContain("SEND_OUTCOME_UNKNOWN");
    expect(meta.copies("job-lost")).toBe(1);

    await meta.stop();
    const down = await job("job-down", "job-down");
    await until(
      async () => String((await gateway.get(one, `/v1/jobs/${down}`)).error).includes("META"),
      10_000,
    );
    await meta.start();
    expect(await ended(down, 30_000)).toMatchObject({ status: "sent" });
    expect(meta.copies("job-down")).toBe(1);
    expect(meta.copies("queued")).toBe(1);
    await kill(worker.child);
  }, 120_000);

  it("a worker killed while Meta has the message: the next one does not send it", async () => {
    meta.plan("job-killed", LATE, "ok");
    const first = await gateway.worker();
    const arrived = meta.arrival("job-killed");
    const id = await job("job-killed", "job-killed");
    await arrived;
    await kill(first.child);
    await gateway.worker();
    const end = await ended(id, 150_000);
    expect(end.status).toBe("failed");
    expect(end.error).toContain("SEND_OUTCOME_UNKNOWN");
    expect(meta.copies("job-killed")).toBe(1);
  }, 200_000);
});

it("nothing the processes wrote has a message, a number or the token", () => {
  const written = one.output() + two.output();
  expect(written).toContain("SEND_OUTCOME_UNKNOWN");
  expect(written).toContain("sending ended but was not recorded");
  for (const secret of ["not-a-real-token", "5500000000001", WORDS]) {
    expect(written).not.toContain(secret);
  }
});
