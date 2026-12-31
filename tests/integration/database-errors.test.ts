/**
 * What the database refuses is said without the values of the statement. The
 * real gateway is made to fail with real errors of Postgres while it handles a
 * customer's number and words, and everything it says or keeps is searched.
 *
 * Runs with `pnpm test:integration` (needs Docker).
 */

import { afterAll, beforeAll, expect, it } from "vitest";

import { Collector, TestGateway, until, wait, type GatewayProcess } from "./support/gateway.js";

const NUMBER = "5500000000777";
const WORDS = "words only the customer reads";
const NAME = "Fictitious Person";

const gateway = new TestGateway();
let api!: GatewayProcess;
const collector = new Collector();
const answers: string[] = [];

beforeAll(async () => {
  await Promise.all([gateway.start(), collector.start()]);
  api = await gateway.api({
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
    SENTRY_DSN: `http://public@127.0.0.1:${collector.port}/1`,
  });
}, 180_000);

afterAll(async () => {
  collector.stop();
  await gateway.stop();
}, 60_000);

const inbound = {
  object: "whatsapp_business_account",
  entry: [
    {
      id: "waba-1",
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: "phone-1" },
            contacts: [{ wa_id: NUMBER, profile: { name: NAME } }],
            messages: [{ id: "wamid.in-1", from: NUMBER, type: "text", text: { body: WORDS } }],
          },
        },
      ],
    },
  ],
};

it("a message to be queued", async () => {
  const res = await gateway.refusing("outbound_jobs", "false", () =>
    gateway.send(api, "refused-async", WORDS, "/v1/messages/async", { to: NUMBER }),
  );
  expect(res.status).toBe(500);
  answers.push(JSON.stringify(res.body));
  expect(api.output()).toMatch(/23514/);
});

it("a value Postgres cannot store, which it quotes back", async () => {
  const res = await gateway.send(api, "nul-async", WORDS, "/v1/messages/async", {
    to: `${NUMBER}\u0000`,
  });
  expect(res.status).toBe(500);
  answers.push(JSON.stringify(res.body));
});

it("a message that left and could not be recorded", async () => {
  const res = await gateway.refusing("outbound_jobs", "false", () =>
    gateway.send(api, "refused-sync", WORDS, "/v1/messages", { to: NUMBER }),
  );
  expect(res.status).toBe(200);
  answers.push(JSON.stringify(res.body));
});

it("a customer's message that could not be kept", async () => {
  const res = await gateway.refusing("inbound_events", "false", () =>
    gateway.webhook(api, inbound),
  );
  expect(res.status).toBe(500);
  answers.push(res.text);
});

it("the queue's worker", async () => {
  const worker = await gateway.worker();
  const id = await gateway.refusing(
    "outbound_jobs",
    "idempotency_key NOT LIKE 'async:%'",
    async () => {
      const res = await gateway.send(api, "worker-refused", WORDS, "/v1/messages/async", {
        to: NUMBER,
      });
      const job = res.body.job_id as string;
      await until(() => gateway.meta.copies(WORDS) === 2, 20_000);
      await until(async () => {
        const now = await gateway.get(api, `/v1/jobs/${job}`);
        return now.status !== "queued" && now.status !== "sending";
      }, 20_000);
      return job;
    },
  );
  answers.push(JSON.stringify(await gateway.get(api, `/v1/jobs/${id}`)));
  answers.push(worker.output());
});

it("nothing said or kept has the number, the words or the name", async () => {
  await wait(6_000); // traces leave every five seconds
  const errors = await gateway.db.query("SELECT last_error FROM outbound_jobs");
  const places = {
    "the log": api.output(),
    "the answers and the worker's log": answers.join("\n"),
    "the queues": await gateway.queueDump(),
    "the traces and the error tracker": collector.received.map((one) => one.body).join("\n"),
    "the stored errors": JSON.stringify(errors.rows),
  };
  expect(places["the queues"]).toContain("worker-refused");
  const found = Object.entries(places).flatMap(([place, text]) =>
    [NUMBER, WORDS, NAME, "not-a-real-token"]
      .filter((value) => text.includes(value))
      .map((value) => `${place}: ${value}`),
  );
  expect(found).toEqual([]);
});

it("and what helps to find the fault is still there", () => {
  const log = api.output();
  expect(log).toContain("23514");
  expect(log).toContain("outbound_jobs");
  expect(log).toContain("inbound_events");
  expect(log).toContain("refuse");
  expect(log).toContain("22P05");
});
