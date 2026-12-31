import type { FastifyInstance, FastifyRequest } from "fastify";

import { errors } from "@/lib/errors.js";
import type { Claim } from "@/modules/idempotency/service.js";

import {
  enqueueMessageBodySchema,
  jobIdParamSchema,
  messageIdParamSchema,
  sendMessageBodySchema,
  tenantHeaderSchema,
} from "./schemas.js";
import { enqueueMessage, getJobStatus, getMessage, sendMessage } from "./service.js";

function claimOf(req: FastifyRequest): Claim {
  // Defesa em profundidade — plugin já garante.
  if (!req.idempotencyClaim) throw errors.internal("idempotency claim missing after middleware");
  return req.idempotencyClaim;
}

export async function messagesRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/v1/messages",
    {
      preHandler: [
        app.requireAuth({ scopes: ["messages:write"] }),
        app.requireRateLimit(),
        app.requireIdempotency({ claims: true }),
      ],
    },
    async (req, reply) => {
      const headers = tenantHeaderSchema.parse({
        "x-tenant-id": req.headers["x-tenant-id"],
      });
      const body = sendMessageBodySchema.parse(req.body);

      const { answer, replayed } = await sendMessage({
        tenantId: headers["x-tenant-id"],
        claim: claimOf(req),
        body,
      });
      if (replayed) void reply.header("idempotent-replay", "true");
      return answer;
    },
  );

  // ----- POST /v1/messages/async -----
  app.post(
    "/v1/messages/async",
    {
      preHandler: [
        app.requireAuth({ scopes: ["messages:write"] }),
        app.requireRateLimit(),
        app.requireIdempotency({ claims: true }),
      ],
    },
    async (req, reply) => {
      const headers = tenantHeaderSchema.parse({
        "x-tenant-id": req.headers["x-tenant-id"],
      });
      const body = enqueueMessageBodySchema.parse(req.body);
      const { answer, replayed } = await enqueueMessage({
        tenantId: headers["x-tenant-id"],
        claim: claimOf(req),
        body,
      });
      if (replayed) void reply.header("idempotent-replay", "true");
      return reply.status(202).send(answer);
    },
  );

  // ----- GET /v1/jobs/:job_id -----
  app.get(
    "/v1/jobs/:job_id",
    {
      preHandler: [app.requireAuth({ scopes: ["messages:write"] }), app.requireRateLimit()],
    },
    async (req) => {
      const { job_id } = jobIdParamSchema.parse(req.params);
      return getJobStatus(req.auth!.appId, job_id);
    },
  );

  // ----- GET /v1/messages/:message_id -----
  // A11 (audit 2026-06-02): OpenAPI declara o endpoint; antes só existia
  // stub 501. Agora resolvido contra outbound_jobs (id == message_id) com
  // scoping por app_id no repository (defesa contra IDOR — outro app
  // recebe 404 igual a "não existe", indistinguível). O service mapeia o
  // status interno (`queued|sending|sent|failed|expired`) para o enum
  // público da spec MessageSendResult (`queued|sent|delivered|read|failed`).
  app.get(
    "/v1/messages/:message_id",
    {
      preHandler: [app.requireAuth({ scopes: ["messages:write"] }), app.requireRateLimit()],
    },
    async (req) => {
      const { message_id } = messageIdParamSchema.parse(req.params);
      return getMessage(req.auth!.appId, message_id);
    },
  );
}
