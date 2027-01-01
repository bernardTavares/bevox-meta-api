/**
 * The events of one change of a Meta webhook.
 *
 * A change of WhatsApp may bring several messages, or several statuses, and
 * Meta's repeat may group them in another way. Each message is an event, and
 * so is each status of a message: that is what is told apart, kept and
 * delivered once. The consumer reads the first message of an event, so it also
 * would not see a second one.
 *
 * The `value` of each event has the shape Meta gives it, with one item. All
 * other fields, and Instagram, stay one event for each change.
 */

type Value = Record<string, unknown>;

export interface MetaEvent {
  value: Value | undefined;
  /** Of an event that is one status of a message: the message's other statuses are not it. */
  status?: string;
}

const isObject = (item: unknown): item is Value => typeof item === "object" && item !== null;

const itemsOf = (value: Value, name: string): Value[] => {
  const list = value[name];
  return Array.isArray(list) ? list.filter(isObject) : [];
};

/**
 * The contact of this item only: the consumer takes the first one for the
 * author of the message. A contact that names nobody else is kept as it came.
 */
function withItsContact(value: Value, who: unknown[]): Value {
  const contacts = itemsOf(value, "contacts");
  if (contacts.length < 2) return value;
  const known: unknown[] = who.filter((id) => id !== undefined);
  const own = contacts.filter((one) => known.includes(one.wa_id) || known.includes(one.user_id));
  return { ...value, contacts: own };
}

export function eventsOfChange(
  object: string,
  field: string | undefined,
  value: Value | undefined,
): MetaEvent[] {
  if (object !== "whatsapp_business_account" || field !== "messages" || !value) return [{ value }];
  const { messages: _messages, statuses: _statuses, ...rest } = value;
  const events: MetaEvent[] = [
    ...itemsOf(value, "messages").map((message) => ({
      value: withItsContact({ ...rest, messages: [message] }, [message.from, message.from_user_id]),
    })),
    ...itemsOf(value, "statuses").map((status) => ({
      value: withItsContact({ ...rest, statuses: [status] }, [
        status.recipient_id,
        status.recipient_user_id,
      ]),
      status: String(status.status),
    })),
  ];
  // Neither: an error of Meta about the number, for instance.
  return events.length > 0 ? events : [{ value }];
}
