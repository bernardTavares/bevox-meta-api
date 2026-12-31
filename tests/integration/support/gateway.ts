/**
 * The real gateway for a test: its own database and Redis, thrown away at the
 * end, and its processes started with the command of the published image. Meta
 * is `StandInMeta`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";

import { importPKCS8, SignJWT } from "jose";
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
      TEST_STAND_IN_META: this.meta.url,
    };
    Object.assign(process.env, this.env);
    this.db = new pg.Pool({ connectionString: this.env.DATABASE_URL, max: 4 });
    await this.seed();
  }

  async stop(): Promise<void> {
    for (const child of this.started) child.kill("SIGKILL");
    await this.meta.stop();
    const { closeDb } = await import("@/db/client.js");
    await closeDb();
    await this.db?.end();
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

  async api(): Promise<GatewayProcess> {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const { child, output } = this.run("src/index.ts", { PORT: String(port) });
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`the gateway did not start: ${output()}`);
      return fetch(`${url}/healthz`).then(
        (res) => res.ok,
        () => false,
      );
    }, 60_000);
    return { url, child, output };
  }

  async worker(): Promise<{ child: ChildProcess; output: () => string }> {
    const { child, output } = this.run("src/workers/outbound-dispatcher.ts", {});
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
  ): Promise<Answer> {
    const res = await fetch(`${to.url}${path}`, {
      method: "POST",
      headers: await this.headers(key),
      body: JSON.stringify({
        channel: "whatsapp",
        to: "5500000000001",
        type: "text",
        content: { body: text },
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
