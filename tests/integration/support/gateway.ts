/**
 * The real gateway for a test: its own database and Redis, thrown away at the
 * end, and its processes started with the command of the published image. Meta
 * is `StandInMeta`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { gunzipSync } from "node:zlib";

import { importPKCS8, SignJWT } from "jose";
import { Redis } from "ioredis";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";

import { StandInMeta } from "./stand-in-meta.js";

const APP_ID = "22222222-2222-7222-8222-222222222222";
const TENANT_ID = "11111111-1111-7111-8111-111111111111";
const WABA_ID = "33333333-3333-7333-8333-333333333333";
const KEY_ID = "44444444-4444-7444-8444-444444444444";

export interface Answer {
  status: number;
  code: string | undefined;
  replay: boolean;
  retryAfter: string | null;
  body: Record<string, unknown>;
}

export interface GatewayProcess {
  url: string;
  child: ChildProcess;
  /** What the process wrote, to look for what must not be there. */
  output: () => string;
}

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });
}

export const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function until(what: () => Promise<boolean> | boolean, forMs: number): Promise<void> {
  const end = Date.now() + forMs;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("waited for something that did not happen");
    await wait(200);
  }
}

export class TestGateway {
  readonly meta = new StandInMeta();
  readonly appId = APP_ID;
  db!: pg.Pool;
  queue!: Redis;
  private postgres: StartedTestContainer | null = null;
  private redis: StartedTestContainer | null = null;
  private readonly started: ChildProcess[] = [];
  private privateKey = "";
  private env: NodeJS.ProcessEnv = {};

  async start(): Promise<void> {
    [this.postgres, this.redis] = await Promise.all([
      new GenericContainer("postgres:16-alpine")
        .withEnvironment({
          POSTGRES_DB: "gateway_test",
          POSTGRES_USER: "gateway",
          POSTGRES_PASSWORD: "gateway_test_password",
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start(),
      new GenericContainer("redis:7-alpine")
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
        .start(),
    ]);
    await this.meta.start();
    this.env = {
      NODE_ENV: "test",
      LOG_LEVEL: "info",
      DATABASE_URL: `postgresql://gateway:gateway_test_password@${this.postgres.getHost()}:${this.postgres.getMappedPort(5432)}/gateway_test`,
      REDIS_URL: `redis://${this.redis.getHost()}:${this.redis.getMappedPort(6379)}`,
      KMS_PROVIDER: "local",
      KMS_KEY_ID: "test-key",
      KMS_LOCAL_MASTER_KEY: Buffer.alloc(32, 0x42).toString("base64"),
      ADMIN_API_KEY: "test-admin-key-1234",
      WORKER_METRICS_PORT: "0",
      META_WEBHOOK_APP_SECRET: "test-webhook-secret",
      TEST_STAND_IN_META: this.meta.url,
    };
    Object.assign(process.env, this.env);
    this.queue = new Redis(this.env.REDIS_URL!, { maxRetriesPerRequest: null });
    this.db = new pg.Pool({ connectionString: this.env.DATABASE_URL, max: 4 });
    await this.seed();
  }

  async stop(): Promise<void> {
    for (const child of this.started) child.kill("SIGKILL");
    await this.meta.stop();
    const { closeDb } = await import("@/db/client.js");
    await closeDb();
    await this.db?.end();
    this.queue?.disconnect();
    await this.postgres?.stop();
    await this.redis?.stop();
  }

  private async seed(): Promise<void> {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const [{ getDb }, schema, { encryptToken }, { __resetEnvCacheForTests }] = await Promise.all([
      import("@/db/client.js"),
      import("@db/schema/index.js"),
      import("@/lib/crypto-envelope.js"),
      import("@/config/env.js"),
    ]);
    __resetEnvCacheForTests();
    const db = getDb();
    await migrate(db, { migrationsFolder: "./db/migrations" });
    await db.insert(schema.consumerApps).values({ id: APP_ID, name: "test-app" });
    await db.insert(schema.appKeys).values({
      id: KEY_ID,
      appId: APP_ID,
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
      validFrom: new Date(Date.now() - 60_000),
    });
    await db.insert(schema.tenants).values({ id: TENANT_ID, appId: APP_ID, displayName: "Test" });
    await db.insert(schema.wabaConnections).values({
      id: WABA_ID,
      tenantId: TENANT_ID,
      appId: APP_ID,
      metaBusinessId: "biz-1",
      metaWabaId: "waba-1",
    });
    await db.insert(schema.phoneNumbers).values({
      wabaConnectionId: WABA_ID,
      metaPhoneId: "phone-1",
      displayPhoneNumber: "+5500000000000",
    });
    const sealed = await encryptToken(Buffer.from("not-a-real-token"), "test-key", {
      tenant_id: TENANT_ID,
      app_id: APP_ID,
      waba_id: WABA_ID,
    });
    await db.insert(schema.wabaTokens).values({
      wabaConnectionId: WABA_ID,
      ...sealed,
      expiresAt: new Date(Date.now() + 86_400_000),
      refreshAt: new Date(Date.now() + 80_000_000),
    });
  }

  private run(
    entry: string,
    env: NodeJS.ProcessEnv,
  ): { child: ChildProcess; output: () => string } {
    const child = spawn(
      process.execPath,
      ["--import", "tsx/esm", "--import", "./tests/integration/support/redirect-graph.mjs", entry],
      { env: { PATH: process.env.PATH, ...this.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let text = "";
    child.stdout!.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (text += chunk.toString()));
    this.started.push(child);
    return { child, output: () => text };
  }

  async api(env: NodeJS.ProcessEnv = {}): Promise<GatewayProcess> {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const { child, output } = this.run("src/index.ts", { PORT: String(port), ...env });
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`the gateway did not start: ${output()}`);
      return fetch(`${url}/healthz`).then(
        (res) => res.ok,
        () => false,
      );
    }, 60_000);
    return { url, child, output };
  }

  async worker(env: NodeJS.ProcessEnv = {}): Promise<{
    child: ChildProcess;
    output: () => string;
  }> {
    const { child, output } = this.run("src/workers/outbound-dispatcher.ts", env);
    await until(() => {
      if (child.exitCode !== null) throw new Error(`the worker did not start: ${output()}`);
      return output().includes("outbound dispatcher started");
    }, 60_000);
    return { child, output };
  }

  private async headers(key?: string): Promise<Record<string, string>> {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({ scope: "messages:write" })
      .setProtectedHeader({ alg: "RS256", kid: KEY_ID })
      .setIssuer(APP_ID)
      .setAudience("bevox-meta-api")
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(await importPKCS8(this.privateKey, "RS256"));
    return {
      authorization: `Bearer ${jwt}`,
      "x-tenant-id": TENANT_ID,
      ...(key ? { "content-type": "application/json", "idempotency-key": key } : {}),
    };
  }

  async send(
    to: { url: string },
    key: string,
    text: string,
    path: "/v1/messages" | "/v1/messages/async" = "/v1/messages",
    more: Record<string, unknown> = {},
  ): Promise<Answer> {
    const res = await fetch(`${to.url}${path}`, {
      method: "POST",
      headers: await this.headers(key),
      body: JSON.stringify({
        channel: "whatsapp",
        to: "5500000000001",
        type: "text",
        content: { body: text },
        ...more,
      }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    return {
      status: res.status,
      code: (body.error as { code?: string } | undefined)?.code,
      replay: res.headers.get("idempotent-replay") === "true",
      retryAfter: res.headers.get("retry-after"),
      body,
    };
  }

  async get(from: { url: string }, path: string): Promise<Record<string, unknown>> {
    const res = await fetch(`${from.url}${path}`, { headers: await this.headers() });
    return (await res.json()) as Record<string, unknown>;
  }

  /** A webhook of Meta, signed with the test's secret. */
  async webhook(to: { url: string }, payload: unknown): Promise<{ status: number; text: string }> {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", "test-webhook-secret").update(body).digest("hex");
    const res = await fetch(`${to.url}/webhooks/meta`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature}` },
      body,
    });
    return { status: res.status, text: await res.text() };
  }

  /** While `during` runs, the database refuses every row of the table that is not like this. */
  async refusing<T>(table: string, except: string, during: () => Promise<T>): Promise<T> {
    await this.db.query(`ALTER TABLE ${table} ADD CONSTRAINT refuse CHECK (${except}) NOT VALID`);
    try {
      return await during();
    } finally {
      await this.db.query(`ALTER TABLE ${table} DROP CONSTRAINT refuse`);
    }
  }

  /** Everything the queues keep, as text. */
  async queueDump(): Promise<string> {
    const all: string[] = [];
    for (const key of await this.queue.keys("bull:*")) {
      if ((await this.queue.type(key)) === "hash") {
        all.push(key, JSON.stringify(await this.queue.hgetall(key)));
      }
    }
    return all.join("\n");
  }

  /** Changes what the queue keeps of a job, to begin a case near its end. */
  async setJob(
    id: string,
    to: { attempts?: number; stalled?: number; started?: number; data?: Record<string, unknown> },
  ): Promise<void> {
    const key = `bull:outbound-meta:${id}`;
    const now = await this.queue.hgetall(key);
    if (to.attempts !== undefined) {
      const opts = JSON.parse(now.opts!) as Record<string, unknown>;
      await this.queue.hset(key, "opts", JSON.stringify({ ...opts, attempts: to.attempts }));
    }
    if (to.stalled !== undefined) await this.queue.hset(key, "stc", to.stalled);
    if (to.started !== undefined) await this.queue.hset(key, "ats", to.started);
    if (to.data !== undefined) {
      const data = JSON.parse(now.data!) as Record<string, unknown>;
      await this.queue.hset(key, "data", JSON.stringify({ ...data, ...to.data }));
    }
  }

  /** Makes a record as old as it would be after this long. */
  async age(key: string, ms: number): Promise<void> {
    await this.db.query(
      `UPDATE idempotency_records
          SET created_at = created_at - $2 * interval '1 millisecond',
              expires_at = expires_at - $2 * interval '1 millisecond'
        WHERE key = $1`,
      [key, ms],
    );
  }
}

export async function kill(child: ChildProcess): Promise<void> {
  const gone = new Promise((done) => child.once("exit", done));
  child.kill("SIGKILL");
  await gone;
}

/** Keeps what the gateway sends to a collector of traces or errors. */
export class Collector {
  /** The bodies, with the address each was sent to. */
  readonly received: Array<{ path: string; body: string }> = [];
  private server: Server | null = null;
  port = 0;

  async start(): Promise<void> {
    this.server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        const zipped = req.headers["content-encoding"] === "gzip";
        const body = (zipped ? gunzipSync(raw) : raw).toString();
        this.received.push({ path: req.url ?? "", body });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((done) => this.server!.listen(0, "127.0.0.1", done));
    this.port = (this.server.address() as { port: number }).port;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

/** A consumer of the gateway that keeps the callbacks it receives, and may refuse some. */
export class CallbackReceiver {
  readonly received: Array<{ job_id: string; status: string; error: { code: string } | null }> = [];
  /** Statuses to answer with, in order; then 200. */
  answers: number[] = [];
  private server: Server | null = null;
  url = "";

  async start(): Promise<void> {
    this.server = createHttpServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        this.received.push(JSON.parse(raw));
        res.writeHead(this.answers.shift() ?? 200).end();
      });
    });
    await new Promise<void>((done) => this.server!.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}/callback`;
  }

  of(jobId: string) {
    return this.received.filter((one) => one.job_id === jobId);
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}
