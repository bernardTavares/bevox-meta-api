/**
 * What really leaves for Sentry, with its own library and this repository's
 * configuration of it: a real request to a Fastify server on this machine, and
 * a transport that keeps the envelopes instead of sending them. The values are
 * made at run time, so that the lines of this file an error quotes do not hold
 * them.
 */
import { randomBytes, randomUUID } from "node:crypto";

import type * as SentryModule from "@sentry/node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const envelopes = vi.hoisted((): string[] => []);

vi.mock("@sentry/node", async (importOriginal) => {
  const real = await importOriginal<typeof SentryModule>();
  return {
    ...real,
    init: (options: Parameters<typeof real.init>[0]) =>
      real.init({
        ...options,
        // On only here: a deployment may turn them on with SENTRY_TRACES_SAMPLE_RATE.
        tracesSampleRate: 1,
        transport: () => ({
          send: (envelope: unknown) => {
            envelopes.push(JSON.stringify(envelope));
            return Promise.resolve({});
          },
          flush: () => Promise.resolve(true),
        }),
      }),
  };
});

const made = (name: string): string => `${name}-${randomUUID()}`;
const values = {
  authorization: made("bearer"),
  adminKey: made("admin"),
  cookie: made("cookie"),
  signature: made("signature"),
  idempotencyKey: made("idempotency"),
  browser: made("browser"),
  query: made("code"),
  body: made("body"),
};
const address = "192.0.2.7";

const ENV: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  DATABASE_URL: "postgresql://bevox:pwd@localhost:5432/test",
  REDIS_URL: "redis://localhost:6379",
  KMS_PROVIDER: "local",
  KMS_KEY_ID: "test-key",
  KMS_LOCAL_MASTER_KEY: randomBytes(32).toString("base64"),
  ADMIN_API_KEY: "test-admin-key-1234",
  SENTRY_DSN: "http://public@127.0.0.1:9/1",
};

let close: () => Promise<void> = () => Promise.resolve();

beforeAll(async () => {
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", undefined);
  const { captureException, initTelemetry } = await import("@/lib/telemetry.js");
  await initTelemetry();
  const Sentry = await import("@sentry/node");
  const { default: fastify } = await import("fastify");
  const app = fastify();
  app.post("/v1/things", async () => {
    captureException(new Error("made by the test"));
    return { ok: true };
  });
  close = () => app.close();
  const origin = await app.listen({ port: 0, host: "127.0.0.1" });
  const answer = await fetch(`${origin}/v1/things?code=${values.query}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${values.authorization}`,
      "x-admin-key": values.adminKey,
      cookie: `session=${values.cookie}`,
      "x-hub-signature-256": values.signature,
      "idempotency-key": values.idempotencyKey,
      "user-agent": values.browser,
      "x-forwarded-for": address,
      "x-request-id": "request-id-kept",
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: values.body }),
  });
  await answer.text();
  await Sentry.flush(3000);
});

afterAll(async () => {
  await close();
  vi.unstubAllEnvs();
});

describe("what leaves for Sentry", () => {
  it("is the error and the trace of the request, with what helps to find it", () => {
    const all = envelopes.join("\n");
    expect(all).toContain('"type":"transaction"');
    const event = envelopes.find((text) => text.includes('"type":"event"')) ?? "";
    expect(event).toContain("made by the test");
    expect(event).toContain("/v1/things");
    expect(event).toContain("request-id-kept");
    expect(event).toContain('"method":"POST"');
  });

  it.each(Object.entries(values))("holds nowhere the request's %s", (_name, value) => {
    expect(envelopes.length).toBeGreaterThan(0);
    expect(envelopes.filter((text) => text.includes(value))).toHaveLength(0);
  });

  it("holds nowhere the address the request came from", () => {
    expect(envelopes.filter((text) => text.includes(address))).toHaveLength(0);
  });
});
