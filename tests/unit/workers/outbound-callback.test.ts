import { createHmac } from "node:crypto";

import { beforeEach, expect, it, vi } from "vitest";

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

const undici = vi.hoisted(() => ({ request: vi.fn<(...args: any[]) => Promise<unknown>>() }));
vi.mock("undici", () => undici);

const { sealOutboundJobSecrets } = await import("@/lib/job-seal.js");
const { deliverCallback } = await import("@/workers/outbound-callback.js");

const ids = { appId: "app-1", tenantId: "tenant-1", jobId: "job-1" };
const callback = {
  job_id: "job-1",
  status: "failed" as const,
  channel: "whatsapp" as const,
  provider_message_id: null,
  error: { code: "SEND_OUTCOME_UNKNOWN", message: "nobody knows" },
};
const payload = async (secret?: string) => ({
  callback,
  callback_url: "https://app.example.com/cb",
  sealed_secrets: await sealOutboundJobSecrets({
    ...ids,
    secrets: { request_body: {}, ...(secret ? { callback_secret: secret } : {}) },
  }),
});
const answers = (statusCode: number) =>
  undici.request.mockResolvedValueOnce({ statusCode, body: { dump: async () => {} } });

beforeEach(() => undici.request.mockReset());

it("sends the end of the job, signed with the job's secret", async () => {
  answers(204);
  await deliverCallback(await payload("shared-secret-123"));
  const [url, options] = undici.request.mock.calls[0]!;
  expect(url).toBe("https://app.example.com/cb");
  expect(JSON.parse(options.body)).toEqual(callback);
  const signature = createHmac("sha256", "shared-secret-123").update(options.body).digest("hex");
  expect(options.headers["x-bevox-signature-256"]).toBe(`sha256=${signature}`);
});

it("has no signature when the job has no secret", async () => {
  answers(200);
  await deliverCallback(await payload());
  expect(undici.request.mock.calls[0]![1].headers).toEqual({ "content-type": "application/json" });
});

it.each([301, 404, 503])("is not taken when the consumer answers %i", async (status) => {
  answers(status);
  await expect(deliverCallback(await payload())).rejects.toThrow(`HTTP ${status}`);
});

it("is not taken when nobody answers", async () => {
  undici.request.mockRejectedValueOnce(new Error("ECONNRESET"));
  await expect(deliverCallback(await payload())).rejects.toThrow("ECONNRESET");
});
