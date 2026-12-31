/**
 * A stand-in for Meta's Graph API that counts what the customer receives.
 *
 * Each text is told apart by its own words, so one stand-in serves many cases.
 * What it does with a request is taken from the list of that text, in order;
 * the last one is repeated.
 */

import { createServer, type Server, type ServerResponse } from "node:http";

export type MetaBehaviour =
  /** Takes the message and says so. */
  | "ok"
  /** Takes the message and the connection breaks before the answer. */
  | "lose"
  /** Takes the message and breaks in the middle of a 200. */
  | "cut"
  /** Takes the message and answers this many milliseconds later. */
  | { lateMs: number }
  /** Does not take it: a status with Meta's own error, or with another body. */
  | { status: number; code?: number; html?: boolean }
  /** Takes the message and answers with an error all the same. */
  | { status: number; code?: number; html?: boolean; took: true };

interface Asked {
  text: string;
  res: ServerResponse;
}

export class StandInMeta {
  readonly received: string[] = [];
  readonly asked: string[] = [];
  private readonly plans = new Map<string, MetaBehaviour[]>();
  private readonly waiting: Array<{ text: string; go: () => void }> = [];
  private server: Server | null = null;
  port = 0;

  plan(text: string, ...behaviours: MetaBehaviour[]): void {
    this.plans.set(text, behaviours);
  }

  /** How many times the customer received this text. */
  copies(text: string): number {
    return this.received.filter((one) => one === text).length;
  }

  /** Resolves when a request with this text has arrived. */
  arrival(text: string): Promise<void> {
    return new Promise((go) => this.waiting.push({ text, go }));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        const body = JSON.parse(raw) as { text: { body: string } };
        this.answer({ text: body.text.body, res });
      });
    });
    await new Promise<void>((done) => this.server!.listen(this.port, "127.0.0.1", done));
    this.port = (this.server.address() as { port: number }).port;
  }

  /** Nobody listens at the address any more, until `start` again. */
  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }

  private answer({ text, res }: Asked): void {
    this.asked.push(text);
    const plans = this.plans.get(text) ?? ["ok"];
    const now = plans.length > 1 ? plans.shift()! : plans[0]!;
    const refuses = typeof now === "object" && "status" in now && !("took" in now);
    if (!refuses) this.received.push(text);
    for (const one of this.waiting.filter((w) => w.text === text)) one.go();

    const id = `wamid.${this.asked.length}`;
    const good = JSON.stringify({ messaging_product: "whatsapp", messages: [{ id }] });
    if (now === "ok") {
      res.writeHead(200, { "content-type": "application/json" }).end(good);
    } else if (now === "lose") {
      res.socket?.destroy();
    } else if (now === "cut") {
      res.writeHead(200, { "content-type": "application/json", "content-length": good.length });
      res.write(good.slice(0, 20), () => res.socket?.destroy());
    } else if ("lateMs" in now) {
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" }).end(good);
        }
      }, now.lateMs);
    } else if (now.html) {
      res.writeHead(now.status, { "content-type": "text/html" }).end("<h1>error</h1>");
    } else {
      res.writeHead(now.status, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { message: "said by the stand-in", type: "OAuthException", code: now.code },
        }),
      );
    }
  }
}
