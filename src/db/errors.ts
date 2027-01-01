/**
 * What the application is told when the database refuses a statement.
 *
 * The errors of the libraries repeat the statement's values: Drizzle writes
 * them in its message, and Postgres quotes them in its own (`invalid input
 * syntax`), in `detail` (`Failing row contains …`) and in `where`. Here they
 * are a customer's number, name and words, and an error travels far: to a log,
 * to the queue (`failedReason`), to a job's stored error, to a callback.
 *
 * So no error of the libraries leaves the database client. `DatabaseError`
 * takes its place where they are thrown, and says what helps to find the
 * fault: the SQLSTATE, the table, the column, the constraint and what the
 * statement was doing. All of these are names of ours, never values.
 */

import { PgPreparedQuery } from "drizzle-orm/pg-core";

export class DatabaseError extends Error {
  override readonly name = "DatabaseError";
  /** The SQLSTATE, or the network's code when the database was not reached. */
  readonly code: string | undefined;
  readonly operation: string;
  readonly table: string | undefined;
  readonly column: string | undefined;
  readonly constraint: string | undefined;

  constructor(
    message: string,
    facts: {
      code?: string;
      operation: string;
      table?: string;
      column?: string;
      constraint?: string;
    },
  ) {
    super(message);
    this.code = facts.code;
    this.operation = facts.operation;
    this.table = facts.table;
    this.column = facts.column;
    this.constraint = facts.constraint;
  }
}

/** What the driver says by itself, before or without the server: it has no values. */
const DRIVER_SAYS =
  /^(connect |getaddrinfo |read |write |timeout exceeded when|Connection terminated|Query read timeout|Client has encountered a connection error|Cannot use a pool after)/;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** "insert outbound_jobs", from the statement; its values are not in its text. */
function operationOf(statement: string): string {
  const verb = /[a-z]+/i.exec(statement)?.[0]?.toLowerCase() ?? "statement";
  const table = /\b(?:into|update|from)\s+"?([a-z_]+)"?/i.exec(statement)?.[1];
  return table ? `${verb} ${table}` : verb;
}

/** The error to throw in the place of a library's, for this statement. */
export function databaseError(err: unknown, statement: string): DatabaseError {
  const cause = (err ?? {}) as Record<string, unknown>;
  const operation = operationOf(statement);
  const facts = {
    operation,
    code: text(cause.code),
    table: text(cause.table),
    column: text(cause.column),
    constraint: text(cause.constraint),
  };
  // Only the server's errors have a severity, and only their words are its own.
  const said = text(cause.message);
  const driver = cause.severity === undefined && said && DRIVER_SAYS.test(said) ? said : undefined;
  const where = (["table", "column", "constraint"] as const)
    .filter((name) => facts[name] !== undefined)
    .map((name) => `${name} ${facts[name]}`);
  const why = driver ?? facts.code ?? text(cause.name) ?? "unknown";
  return new DatabaseError(`Database error in ${operation}: ${[why, ...where].join(", ")}`, facts);
}

interface RunsStatements {
  queryWithCache(statement: string, params: unknown, run: () => Promise<unknown>): Promise<unknown>;
}

/**
 * Every statement of Drizzle, in a transaction or not, runs through this one
 * method, which is where it puts the values in the error. It is not part of
 * its public interface: if a new version moves it, the process does not start,
 * and `tests/integration/database-errors.test.ts` fails.
 */
export function keepValuesOutOfErrors(): void {
  const prototype = PgPreparedQuery.prototype as unknown as RunsStatements;
  const original = prototype.queryWithCache;
  if (typeof original !== "function") {
    throw new Error("drizzle-orm changed: the errors of the database would carry values");
  }
  prototype.queryWithCache = async function (statement, params, run) {
    try {
      return await original.call(this, statement, params, run);
    } catch (err) {
      if (err instanceof Error && err.name === "DatabaseError") throw err;
      throw databaseError((err as { cause?: unknown } | null)?.cause ?? err, statement);
    }
  };
}
