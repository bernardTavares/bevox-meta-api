/**
 * One change of Meta's webhook, cut into its events: each message and each
 * status alone, in the shape Meta gives it.
 */

import { describe, expect, it } from "vitest";

import { eventsOfChange } from "@/modules/inbound/events-of-change.js";

const WABA = "whatsapp_business_account";
const metadata = { phone_number_id: "phone-1" };
const contact = (wa_id: string) => ({ wa_id, profile: { name: `name of ${wa_id}` } });

describe("eventsOfChange", () => {
  it("one message, or one status: the value as it came", () => {
    const message = { metadata, contacts: [contact("1")], messages: [{ id: "a", from: "1" }] };
    const status = { metadata, statuses: [{ id: "b", status: "read", recipient_id: "1" }] };
    expect(eventsOfChange(WABA, "messages", message)).toEqual([{ value: message }]);
    expect(eventsOfChange(WABA, "messages", status)).toEqual([{ value: status, status: "read" }]);
  });

  it("each message with its own contact, whatever the order of the contacts", () => {
    const events = eventsOfChange(WABA, "messages", {
      metadata,
      contacts: [contact("2"), contact("1")],
      messages: [
        { id: "a", from: "1" },
        { id: "b", from: "2" },
      ],
    });
    expect(events.map((event) => event.value)).toEqual([
      { metadata, contacts: [contact("1")], messages: [{ id: "a", from: "1" }] },
      { metadata, contacts: [contact("2")], messages: [{ id: "b", from: "2" }] },
    ]);
  });

  it("two messages of one customer: the one contact goes with both", () => {
    const events = eventsOfChange(WABA, "messages", {
      contacts: [contact("1")],
      messages: [
        { id: "a", from: "1" },
        { id: "b", from: "1" },
      ],
    });
    expect(events.map((event) => event.value!.contacts)).toEqual([[contact("1")], [contact("1")]]);
  });

  it("no message and no status, another field, or Instagram: one event, untouched", () => {
    const error = { metadata, errors: [{ code: 1 }] };
    const echoes = { message_echoes: [{ id: "a" }, { id: "b" }] };
    const instagram = { messages: [{ id: "a" }, { id: "b" }] };
    expect(eventsOfChange(WABA, "messages", error)).toEqual([{ value: error }]);
    expect(eventsOfChange(WABA, "smb_message_echoes", echoes)).toEqual([{ value: echoes }]);
    expect(eventsOfChange("instagram", "messages", instagram)).toEqual([{ value: instagram }]);
    expect(eventsOfChange(WABA, "messages", undefined)).toEqual([{ value: undefined }]);
  });
});
