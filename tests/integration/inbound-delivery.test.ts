/**
 * What a customer writes, and each status of a message, reaches the consumer
 * once, whatever fails in the middle. Meta repeats what it did not hear a 200
 * to, so an error is an answer; a 200 to something not kept is a message lost.
 *
 * The real gateway and its worker, their Postgres and their Redis. The test
 * signs the webhooks as Meta does and counts what the consumer receives.
 *
 * Runs with `pnpm test:integration` (needs Docker).
 */

import type { ChildProcess } from "node:child_process";

import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import {
  EventConsumer,
  kill,
  TestGateway,
  until,
  wait,
  type GatewayProcess,
} from "./support/gateway.js";

const gateway = new TestGateway();
const consumer = new EventConsumer();
let one!: GatewayProcess;
let two!: GatewayProcess;
let workers: ChildProcess[] = [];
let main = "";

beforeAll(async () => {
  await Promise.all([gateway.start(), consumer.start()]);
  main = await gateway.subscribe("main");
  [one, two] = await Promise.all([gateway.api(), gateway.api()]);
}, 180_000);

afterEach(async () => {
  await Promise.all(workers.filter((child) => child.signalCode === null).map(kill));
  workers = [];
  consumer.answers = [];
  consumer.lateMs = 0;
});

afterAll(async () => {
  consumer.stop();
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  await gateway.stop();
}, 60_000);

async function worker(env: NodeJS.ProcessEnv = {}) {
  const started = await gateway.deliveryWorker(env);
  workers.push(started.child);
  return started;
}

const CUSTOMER = "5500000000001";

const change = (value: Record<string, unknown>, field = "messages") => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: "waba-1",
      changes: [
        {
          field,
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: "phone-1" },
            ...value,
          },
        },
      ],
    },
  ],
});

const text = (id: string, from = CUSTOMER) => ({
  id,
  from,
  timestamp: "1780000000",
  type: "text",
  text: { body: `words of ${id}` },
});

const messages = (...ids: string[]) => change({ messages: ids.map((id) => text(id)) });

const status = (id: string, ...names: string[]) =>
  change({ statuses: names.map((name) => ({ id, status: name, recipient_id: CUSTOMER })) });

const statusesOf = (wamid: string) =>
  consumer
    .of(wamid)
    .flatMap((event) => event.data.statuses!)
    .map((item) => item.status)
    .sort();

/** Waits for what must arrive, and a while more for what must not. */
async function arrives(count: number, what: () => unknown[], forMs = 20_000) {
  await until(() => what().length >= count, forMs);
  await wait(1_500);
  expect(what()).toHaveLength(count);
}

const eventsOf = async (wamid: string) =>
  (await gateway.db.query("SELECT id FROM inbound_events WHERE meta_event_id = $1", [wamid])).rows;

it("a message arrives, once, and Meta's repeat adds nothing", async () => {
  await worker();
  expect((await gateway.webhook(one, messages("plain"))).status).toBe(200);
  await arrives(1, () => consumer.of("plain"));
  expect(consumer.of("plain")[0]).toMatchObject({
    event_type: "message.received",
    data: { messages: [text("plain")] },
  });
  expect((await gateway.webhook(two, messages("plain"))).status).toBe(200);
  await arrives(1, () => consumer.of("plain"));
}, 60_000);

it("the database refuses the event: an error, and the repeat arrives", async () => {
  await worker();
  await gateway.refusing("inbound_events", "meta_event_id <> 'refused'", async () => {
    expect((await gateway.webhook(one, messages("refused"))).status).toBe(500);
  });
  expect((await gateway.webhook(one, messages("refused"))).status).toBe(200);
  await arrives(1, () => consumer.of("refused"));
}, 60_000);

it("the database answers nothing: no 200 until the event is kept", async () => {
  await worker();
  let first: Promise<{ status: number }> | undefined;
  await gateway.frozen("postgres", async () => {
    first = gateway.webhook(one, messages("silent-database"));
    expect(await Promise.race([first, wait(4_000)])).toBeUndefined();
  });
  // Meta did not wait either: its repeat meets the first one, still being handled.
  expect((await gateway.webhook(two, messages("silent-database"))).status).toBe(200);
  await first;
  await arrives(1, () => consumer.of("silent-database"));
}, 60_000);

it("the queue answers nothing: an error in seconds, and the repeat arrives once", async () => {
  await worker();
  await gateway.frozen("redis", async () => {
    const began = Date.now();
    expect((await gateway.webhook(one, messages("silent-queue"))).status).toBe(500);
    expect(Date.now() - began).toBeLessThan(8_000);
  });
  expect((await gateway.webhook(one, messages("silent-queue"))).status).toBe(200);
  await arrives(1, () => consumer.of("silent-queue"));
}, 60_000);

it("killed with the event stored and not queued: the repeat queues it, under the same id", async () => {
  await worker();
  const dying = await gateway.api();
  await gateway.frozen("redis", async () => {
    void gateway.webhook(dying, messages("killed")).catch(() => undefined);
    await until(async () => (await eventsOf("killed")).length === 1, 10_000);
    await kill(dying.child);
  });
  const [stored] = await eventsOf("killed");
  await wait(1_500);
  expect(consumer.of("killed")).toHaveLength(0);
  expect((await gateway.webhook(one, messages("killed"))).status).toBe(200);
  await arrives(1, () => consumer.of("killed"));
  expect(consumer.of("killed")[0]!.event_id).toBe(stored.id);
}, 60_000);

it("queued for one of two consumers: the repeat reaches the other, and not the first again", async () => {
  const other = await gateway.subscribe("other");
  try {
    expect((await gateway.webhook(one, messages("half"))).status).toBe(200);
    const [event] = await eventsOf("half");
    const lost = (await gateway.jobs("webhook-delivery")).filter(
      (name) => name.includes(other) && name.includes(event.id),
    );
    expect(lost).toHaveLength(1);
    await gateway.queue.del(`bull:webhook-delivery:${lost[0]}`);
    await gateway.queue.lrem("bull:webhook-delivery:wait", 0, lost[0]!);
    await worker();
    await arrives(1, () => consumer.of("half"));
    expect((await gateway.webhook(one, messages("half"))).status).toBe(200);
    await arrives(1, () => consumer.of("half", "other"));
    expect(consumer.of("half", "main")).toHaveLength(1);
  } finally {
    await gateway.db.query("UPDATE webhook_subscriptions SET status = 'disabled' WHERE id = $1", [
      other,
    ]);
  }
}, 60_000);

it("a subscription receives only the types it asked for", async () => {
  const statuses = await gateway.subscribe("statuses-only", ["message.status_updated"]);
  await worker();
  await gateway.webhook(one, messages("filtered-in"));
  await gateway.webhook(one, status("filtered-out", "sent"));
  await arrives(1, () => consumer.of("filtered-in"));
  await arrives(2, () => consumer.of("filtered-out"));
  expect(consumer.of("filtered-out", "statuses-only")).toHaveLength(1);
  await gateway.db.query("UPDATE webhook_subscriptions SET status = 'disabled' WHERE id = $1", [
    statuses,
  ]);
}, 60_000);

it("twenty equal webhooks at one instant, on two processes: one event", async () => {
  await worker();
  const all = await Promise.all(
    Array.from({ length: 20 }, (_, n) =>
      gateway.webhook(n % 2 ? one : two, messages("at-once-1", "at-once-2")),
    ),
  );
  expect(all.map((res) => res.status)).toEqual(Array(20).fill(200));
  await arrives(1, () => consumer.of("at-once-1"));
  expect(consumer.of("at-once-2")).toHaveLength(1);
  expect(await eventsOf("at-once-1")).toHaveLength(1);
}, 60_000);

it("a repeat days later, with nothing left in Redis: nothing new", async () => {
  await worker();
  await gateway.webhook(one, messages("days-later"));
  await arrives(1, () => consumer.of("days-later"));
  await kill(workers.pop()!);
  await gateway.queue.flushall();
  await gateway.db.query(
    "UPDATE inbound_events SET received_at = now() - interval '6 days' WHERE meta_event_id = 'days-later'",
  );
  await worker();
  expect((await gateway.webhook(one, messages("days-later"))).status).toBe(200);
  await arrives(1, () => consumer.of("days-later"));
}, 60_000);

it("each status of a message arrives once, in whatever order and company", async () => {
  await worker();
  for (const payload of [
    status("sent-by-us", "read"),
    status("sent-by-us", "sent"),
    status("sent-by-us", "sent"),
    status("sent-by-us", "sent", "delivered"),
    status("sent-by-us", "read", "delivered"),
  ]) {
    expect((await gateway.webhook(one, payload)).status).toBe(200);
  }
  await arrives(3, () => consumer.of("sent-by-us"));
  expect(statusesOf("sent-by-us")).toEqual(["delivered", "read", "sent"]);
  expect(consumer.of("sent-by-us").every((event) => event.data.statuses!.length === 1)).toBe(true);
}, 60_000);

it("a change with two messages: each is an event, with its own customer, and one already seen is not told again", async () => {
  await worker();
  const other = "5500000000002";
  const contacts = [
    { wa_id: CUSTOMER, profile: { name: "First" } },
    { wa_id: other, profile: { name: "Second" } },
  ];
  await gateway.webhook(one, messages("pair-1"));
  const pair = change({ contacts, messages: [text("pair-1"), text("pair-2", other)] });
  expect((await gateway.webhook(one, pair)).status).toBe(200);
  await arrives(1, () => consumer.of("pair-2"));
  expect(consumer.of("pair-1")).toHaveLength(1);
  // The server reads the first message and the first contact of an event.
  expect(consumer.of("pair-2")[0]!.data).toMatchObject({
    messages: [text("pair-2", other)],
    contacts: [contacts[1]],
  });
}, 60_000);

it("messages and statuses in one change: none hides the other", async () => {
  await worker();
  const both = change({
    messages: [text("mixed-in")],
    statuses: [{ id: "mixed-out", status: "delivered", recipient_id: CUSTOMER }],
  });
  await gateway.webhook(one, both);
  await arrives(1, () => consumer.of("mixed-in"));
  await arrives(1, () => consumer.of("mixed-out"));
  expect(consumer.of("mixed-in")[0]!.event_type).toBe("message.received");
  expect(consumer.of("mixed-out")[0]!.event_type).toBe("message.status_updated");
}, 60_000);

it("two photos in one change: both are fetched, once, and each event names its own", async () => {
  await worker();
  const photo = (n: number) => ({
    id: `photo-${n}`,
    from: CUSTOMER,
    timestamp: "1780000000",
    type: "image",
    image: { id: `media-${n}`, mime_type: "image/jpeg" },
  });
  const both = change({ messages: [photo(1), photo(2)] });
  await gateway.webhook(one, both);
  await gateway.webhook(one, both);
  await arrives(1, () => consumer.of("photo-1"));
  await arrives(1, () => consumer.of("photo-2"));
  expect(consumer.of("photo-2")[0]!.data.media).toMatchObject([{ media_key: "media-2" }]);
  const fetched = [];
  for (const name of await gateway.jobs("media-download")) {
    const data = await gateway.queue.hget(`bull:media-download:${name}`, "data");
    fetched.push((JSON.parse(data!) as { media_id: string }).media_id);
  }
  expect(fetched.sort()).toEqual(["media-1", "media-2"]);
}, 60_000);

it("words the database cannot keep as they are do not lose the message", async () => {
  await worker();
  const odd = { ...text("odd-words"), text: { body: "a\u0000b \ud83d c 😀" } };
  expect((await gateway.webhook(one, change({ messages: [odd] }))).status).toBe(200);
  await arrives(1, () => consumer.of("odd-words"));
  expect(consumer.of("odd-words")[0]!.data.messages![0]!.text!.body).toBe("a�b � c \u{1f600}");
}, 60_000);

it("a webhook of 2 MB is taken", async () => {
  await worker();
  const long = { ...text("long"), text: { body: "x".repeat(2_000_000) } };
  expect((await gateway.webhook(one, change({ messages: [long] }))).status).toBe(200);
  await arrives(1, () => consumer.of("long"));
}, 60_000);

it("events kept by the version before are recognised, and finished if they were not", async () => {
  const keep = async (type: string, wamid: string, payload: unknown) =>
    gateway.db.query(
      `INSERT INTO inbound_events (id, app_id, tenant_id, event_type, meta_event_id, payload_json)
       SELECT gen_random_uuid(), app_id, id, $1, $2, $3 FROM tenants`,
      [type, wamid, JSON.stringify(payload)],
    );
  const value = (payload: ReturnType<typeof change>) => payload.entry[0]!.changes[0]!.value;
  await keep("message.received", "before", value(messages("before")));
  await keep("message.received", "before", value(messages("before")));
  await keep("message.status_updated", "before-out", value(status("before-out", "sent")));
  await worker();
  await gateway.webhook(one, messages("before"));
  await gateway.webhook(one, status("before-out", "sent"));
  await gateway.webhook(one, status("before-out", "delivered"));
  await arrives(1, () => consumer.of("before"));
  await arrives(2, () => consumer.of("before-out"));
  expect(await eventsOf("before")).toHaveLength(2);
  expect(await eventsOf("before-out")).toHaveLength(2);
}, 60_000);

it("the worker dies again and again with the message in its hands: it arrives, under one id", async () => {
  consumer.lateMs = 60_000;
  await gateway.webhook(one, messages("worker-dies"));
  for (const times of [1, 2, 3]) {
    const { child } = await worker();
    await until(() => consumer.of("worker-dies").length === times, 90_000);
    await kill(child);
  }
  consumer.lateMs = 0;
  await worker();
  const delivered = async () =>
    (
      await gateway.db.query(
        `SELECT d.status FROM webhook_deliveries d JOIN inbound_events e ON e.id = d.inbound_event_id
          WHERE e.meta_event_id = 'worker-dies'`,
      )
    ).rows[0]?.status === "delivered";
  await until(delivered, 90_000);
  expect(new Set(consumer.of("worker-dies").map((event) => event.event_id)).size).toBe(1);
}, 400_000);

it("refused to the end: kept apart, and a replay takes it to the consumer as it was", async () => {
  const { replayDeadLetters } = await import("@/modules/webhooks/service.js");
  const { listDeadLetterDeliveries } = await import("@/modules/webhooks/repository.js");
  consumer.answers = [500, 500];
  await worker({ WEBHOOK_DELIVERY_MAX_RETRIES: "2" });
  const patient = await gateway.api({ WEBHOOK_DELIVERY_MAX_RETRIES: "2" });
  await gateway.webhook(patient, messages("refused-to-the-end"));
  await until(async () => (await listDeadLetterDeliveries(main)).length === 1, 20_000);
  // Two presses at once are one replay.
  const presses = await Promise.all([replayDeadLetters(main), replayDeadLetters(main)]);
  expect(presses.map((press) => press.replayed).sort()).toEqual([0, 1]);
  await arrives(3, () => consumer.of("refused-to-the-end"));
  const told = consumer.of("refused-to-the-end");
  expect(new Set(told.map((event) => event.event_id)).size).toBe(1);
  expect(told.map((event) => event.event_type)).toEqual(Array(3).fill("message.received"));
}, 60_000);

it("a delivery that breaks before it leaves, to the end, is kept apart too", async () => {
  const { listDeadLetterDeliveries } = await import("@/modules/webhooks/repository.js");
  const quick = await gateway.api({ WEBHOOK_DELIVERY_MAX_RETRIES: "2" });
  await gateway.webhook(quick, messages("no-secret"));
  // Another master key: the subscription's secret cannot be read.
  await worker({ KMS_LOCAL_MASTER_KEY: Buffer.alloc(32, 1).toString("base64") });
  await until(async () => (await listDeadLetterDeliveries(main)).length === 1, 20_000);
  expect(consumer.of("no-secret")).toHaveLength(0);
}, 60_000);
