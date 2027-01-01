/**
 * Repository de InboundEvent, com as entregas que cada evento pede.
 */

import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";

import {
  inboundEvents,
  webhookDeliveries,
  webhookSubscriptions,
  type InboundEvent,
  type WebhookDelivery,
  type WebhookSubscription,
} from "@db/schema/index.js";

import { getDb, type Database } from "@/db/client.js";

/** A connection or a transaction. */
type Reader = Pick<Database, "select">;

export interface StoreInboundEventInput {
  appId: string | null;
  tenantId: string | null;
  eventType: string;
  metaEventId: string | null;
  /** Of an event that is one status of a message. */
  status?: string;
  /** Before this instant an equal event was another one. Absent: it is always the same. */
  sameSince?: Date;
  payloadJson: Record<string, unknown>;
}

export interface StoredInboundEvent {
  event: InboundEvent;
  /** False when it was already here: Meta repeated it. */
  created: boolean;
  /** Those the consumers have not received, and that nobody gave up. */
  toDeliver: WebhookDelivery[];
}

/** The event Meta is telling again, as it was kept. A status is told apart by its own word. */
async function findEqualEvent(
  db: Reader,
  input: StoreInboundEventInput & { metaEventId: string },
): Promise<InboundEvent | undefined> {
  const scope = sql`${inboundEvents.appId} IS NOT DISTINCT FROM ${input.appId}
    AND ${inboundEvents.tenantId} IS NOT DISTINCT FROM ${input.tenantId}`;
  const [row] = await db
    .select()
    .from(inboundEvents)
    .where(
      and(
        eq(inboundEvents.metaEventId, input.metaEventId),
        eq(inboundEvents.eventType, input.eventType),
        scope,
        input.status === undefined
          ? undefined
          : sql`${inboundEvents.payloadJson} -> 'statuses' -> 0 ->> 'status' = ${input.status}`,
        input.sameSince && gt(inboundEvents.receivedAt, input.sameSince),
      ),
    )
    .orderBy(asc(inboundEvents.id))
    .limit(1);
  return row;
}

/**
 * Keeps an event once, with one delivery for each subscription that wants it,
 * all or nothing. The deliveries are what is left to do: whoever hears of the
 * event again finds here which consumers did not receive it.
 *
 * Two equal webhooks may arrive at one instant, on two processes. The lock of
 * Postgres makes the second wait for the first and find what it kept. It is a
 * lock, and not a unique index, because equal rows are already there (the
 * statuses of a message had one identifier, and a repeat after a day was kept
 * again), and because the version before must go on inserting meanwhile.
 */
export async function storeInboundEvent(
  input: StoreInboundEventInput,
): Promise<StoredInboundEvent> {
  return getDb().transaction(async (tx) => {
    const { metaEventId } = input;
    let known: InboundEvent | undefined;
    if (metaEventId !== null) {
      const name = JSON.stringify([input.eventType, metaEventId, input.status]);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`);
      known = await findEqualEvent(tx, { ...input, metaEventId });
    }
    const [event] = known
      ? [known]
      : await tx
          .insert(inboundEvents)
          .values({
            appId: input.appId,
            tenantId: input.tenantId,
            eventType: input.eventType,
            metaEventId,
            payloadJson: input.payloadJson,
          })
          .returning();
    if (!event) throw new Error("inbound_event insert returned no row");

    let deliveries = known
      ? await tx
          .select()
          .from(webhookDeliveries)
          .where(eq(webhookDeliveries.inboundEventId, event.id))
      : [];
    if (deliveries.length === 0 && event.appId !== null) {
      const wanted = (await listActiveSubscriptions(event.appId, event.tenantId, tx)).filter(
        (sub) =>
          sub.eventTypesFilter.length === 0 || sub.eventTypesFilter.includes(event.eventType),
      );
      if (wanted.length > 0) {
        deliveries = await tx
          .insert(webhookDeliveries)
          .values(wanted.map((sub) => ({ subscriptionId: sub.id, inboundEventId: event.id })))
          .returning();
      }
    }
    return {
      event,
      created: !known,
      toDeliver: deliveries.filter((one) => one.status === "pending" || one.status === "failed"),
    };
  });
}

export async function findInboundEventById(id: string): Promise<InboundEvent | null> {
  const rows = await getDb().select().from(inboundEvents).where(eq(inboundEvents.id, id)).limit(1);
  return rows[0] ?? null;
}

/**
 * Lista subscriptions ativas para um app. Inclui as globais (tenant_id null)
 * e as do tenant específico (quando tenantId é fornecido).
 */
export async function listActiveSubscriptions(
  appId: string,
  tenantId: string | null,
  db: Reader = getDb(),
): Promise<WebhookSubscription[]> {
  const tenantFilter = tenantId
    ? or(isNull(webhookSubscriptions.tenantId), eq(webhookSubscriptions.tenantId, tenantId))
    : isNull(webhookSubscriptions.tenantId);

  return db
    .select()
    .from(webhookSubscriptions)
    .where(
      and(
        eq(webhookSubscriptions.appId, appId),
        eq(webhookSubscriptions.status, "active"),
        tenantFilter,
      ),
    );
}
