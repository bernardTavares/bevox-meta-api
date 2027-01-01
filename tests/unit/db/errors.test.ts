import { DrizzleQueryError } from "drizzle-orm/errors";
import { expect, it } from "vitest";

import { databaseError } from "@/db/errors.js";
import { serializeErrorRedacted } from "@/lib/redact.js";

const NUMBER = "5500000000777";
const INSERT = 'insert into "outbound_jobs" ("id", "payload_json") values ($1, $2)';

/** An error as Postgres gives it, with the customer's number wherever it may quote it. */
const refused = Object.assign(new Error(`invalid input syntax for type json: "${NUMBER}"`), {
  severity: "ERROR",
  code: "23514",
  table: "outbound_jobs",
  constraint: "refuse",
  detail: `Failing row contains (${NUMBER}).`,
  where: `JSON data, line 1: {"to":"${NUMBER}`,
});

it("says what was refused and where, and none of the values", () => {
  const err = databaseError(refused, INSERT);
  expect(err.message).toBe(
    "Database error in insert outbound_jobs: 23514, table outbound_jobs, constraint refuse",
  );
  expect(err).toMatchObject({ name: "DatabaseError", code: "23514", constraint: "refuse" });
  const everything = JSON.stringify([err, serializeErrorRedacted(err)]) + err.stack + String(err);
  expect(everything).not.toContain(NUMBER);
  expect(err.cause).toBeUndefined();
});

it.each([
  [new Error("timeout exceeded when trying to connect"), "timeout exceeded when trying to connect"],
  [
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    "connect ECONNREFUSED",
  ],
  [new TypeError(`cannot convert ${NUMBER}`), "TypeError"],
  [null, "unknown"],
])("keeps the driver's own words only when they have no values", (err, said) => {
  expect(databaseError(err, "select 1 from tenants").message).toBe(
    `Database error in select tenants: ${said}`,
  );
});

it("an error of a library that reaches a log shows named fields only", () => {
  const redis = Object.assign(new Error("OOM command not allowed"), {
    command: { name: "publish", args: ["events:app", `{"from":"${NUMBER}"}`] },
  });
  expect(JSON.stringify(serializeErrorRedacted(redis))).not.toContain(NUMBER);
  // The reason for `databaseError`: this one has the values in its message.
  const raw = new DrizzleQueryError(INSERT, [NUMBER], refused);
  expect(raw.message).toContain(NUMBER);
});
