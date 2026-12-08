/**
 * The data layer: plain SQL over one synchronous SQLite connection per process.
 *
 * Queries are written as `sql` tagged templates. Interpolated values always
 * become bound `?` parameters (through `toParam`: Date → epoch ms, boolean →
 * 0/1, undefined → NULL); nested `sql` fragments are spliced in as SQL. Rows
 * come back through `fromRow` (date columns → Date, JSON columns → parsed).
 *
 * Both drivers (bun:sqlite, node:sqlite) are synchronous, and so is this API:
 * a statement runs to completion before anything else in the process can, so
 * a `transaction()` body — which must not `await` — can never interleave with
 * another request's queries.
 */
import { type Database, type Statement, openDatabase } from "./sqlite";

/** Default location inside the containers; overridable for dev/tests. */
export const DEFAULT_DATABASE_PATH = "/data/db/print.sqlite";

export function databasePath(): string {
  return process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH;
}

// ------------------------------------------------------------------ sql``

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A piece of SQL text with its bound parameters. */
export class Sql {
  constructor(
    readonly text: string,
    readonly params: readonly unknown[],
  ) {}
}

/** Build a statement or fragment. `${value}` binds a parameter; `${sql`…`}`
 *  splices a fragment. */
export function sql(strings: TemplateStringsArray, ...values: unknown[]): Sql {
  let text = strings[0]!;
  const params: unknown[] = [];
  values.forEach((value, i) => {
    if (value instanceof Sql) {
      text += value.text;
      params.push(...value.params);
    } else {
      text += "?";
      params.push(value);
    }
    text += strings[i + 1]!;
  });
  return new Sql(text, params);
}

/** A quoted identifier (table or column); only plain names are accepted. */
sql.id = (name: string): Sql => {
  if (!IDENTIFIER.test(name)) throw new Error(`Invalid SQL identifier: ${name}`);
  return new Sql(`"${name}"`, []);
};

/** Fragments joined by `separator` (", " by default). */
sql.join = (parts: readonly Sql[], separator = ", "): Sql =>
  new Sql(
    parts.map((p) => p.text).join(separator),
    parts.flatMap((p) => p.params),
  );

/** `(?, ?, …)` for an IN list. An empty list matches nothing: `(NULL)`. */
sql.in = (values: readonly unknown[]): Sql =>
  values.length === 0 ? new Sql("(NULL)", []) : new Sql(`(${values.map(() => "?").join(", ")})`, [...values]);

/** `"a" = ?, "b" = ?` for an UPDATE … SET. Keys whose value is undefined are
 *  left out (the column keeps its value). */
sql.set = (values: Record<string, unknown>): Sql => {
  const parts = Object.entries(values)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => sql`${sql.id(k)} = ${v}`);
  if (parts.length === 0) throw new Error("sql.set needs at least one column");
  return sql.join(parts);
};

/** Constant SQL text. Never pass anything derived from input. */
sql.raw = (text: string): Sql => new Sql(text, []);

/** An empty fragment, for optional clauses. */
sql.empty = new Sql("", []);

// ---------------------------------------------------------------- handle

interface Handle {
  database: Database;
  statements: Map<string, Statement>;
}

const globalForDb = globalThis as unknown as { printDb?: Handle };

function handle(): Handle {
  globalForDb.printDb ??= { database: openDatabase(databasePath()), statements: new Map() };
  return globalForDb.printDb;
}

function prepare(text: string) {
  const h = handle();
  let statement = h.statements.get(text);
  if (!statement) {
    statement = h.database.prepare(text);
    h.statements.set(text, statement);
  }
  return statement;
}

/** Every row the query returns. */
export function all<T>(query: Sql): T[] {
  return prepare(query.text).all(query.params) as T[];
}

/** The first row, or undefined. */
export function get<T>(query: Sql): T | undefined {
  return all<T>(query)[0];
}

/** Run a statement that returns no rows; the number of rows it changed. */
export function run(query: Sql): { changes: number } {
  return prepare(query.text).run(query.params);
}

/** Insert one row. Keys whose value is undefined are left out, so the column
 *  default applies. `conflict` is appended verbatim (an ON CONFLICT clause). */
export function insert(table: string, row: Record<string, unknown>, conflict: Sql = sql.empty): { changes: number } {
  const entries = Object.entries(row).filter(([, v]) => v !== undefined);
  return run(
    sql`INSERT INTO ${sql.id(table)} (${sql.join(entries.map(([k]) => sql.id(k)))}) VALUES (${sql.join(entries.map(([, v]) => sql`${v}`))}) ${conflict}`,
  );
}

/** Insert one row and return it as stored (defaults applied). */
export function insertReturning<T>(table: string, row: Record<string, unknown>, conflict: Sql = sql.empty): T {
  const entries = Object.entries(row).filter(([, v]) => v !== undefined);
  const stored = get<T>(
    sql`INSERT INTO ${sql.id(table)} (${sql.join(entries.map(([k]) => sql.id(k)))}) VALUES (${sql.join(entries.map(([, v]) => sql`${v}`))}) ${conflict} RETURNING *`,
  );
  if (!stored) throw new Error(`INSERT INTO ${table} returned no row`);
  return stored;
}

/** Replace the process-wide handle (tests: a fresh ":memory:" database). */
export function useDatabase(path: string): void {
  closeDatabase();
  globalForDb.printDb = { database: openDatabase(path), statements: new Map() };
}

export function closeDatabase(): void {
  const h = globalForDb.printDb;
  globalForDb.printDb = undefined;
  depth = 0;
  h?.database.close();
}

/** Raw access for the migrator and maintenance (VACUUM INTO, pragmas). */
export function rawDatabase(): Database {
  return handle().database;
}

// ------------------------------------------------------------ transactions

let depth = 0;

type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * Run `fn` in a write transaction (BEGIN IMMEDIATE: takes the write lock up
 * front, so two processes never deadlock upgrading read locks). Nested calls
 * join the outer transaction. `fn` must be synchronous: an `await` inside
 * would let other work run on this connection mid-transaction.
 *
 * Keep the body short: SQLite has one writer at a time, so a long transaction
 * stalls the other process's writes (up to busy_timeout).
 */
export function transaction<T>(fn: () => NotPromise<T>): T {
  if (depth > 0) return checked(fn());
  const database = handle().database;
  database.exec("BEGIN IMMEDIATE");
  depth++;
  try {
    const result = checked(fn());
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // already rolled back by SQLite (e.g. SQLITE_FULL); keep the first error
    }
    throw error;
  } finally {
    depth--;
  }
}

function checked<T>(result: T): T {
  if (result && typeof (result as { then?: unknown }).then === "function") {
    throw new TypeError("transaction() body must be synchronous");
  }
  return result;
}

// ------------------------------------------------------------------ misc

/** Serialize a value for a JSON column. */
export function json(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("Value is not JSON-serializable");
  return text;
}

export function newId(): string {
  return crypto.randomUUID();
}

/** SQLite UNIQUE / PRIMARY KEY violation. */
export function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: unknown; errcode?: unknown; message?: unknown } | null;
  if (!e) return false;
  // node:sqlite: code ERR_SQLITE_ERROR + errcode 2067 (SQLITE_CONSTRAINT_UNIQUE) / 1555 (PRIMARYKEY);
  // bun:sqlite: code "SQLITE_CONSTRAINT_UNIQUE" / "SQLITE_CONSTRAINT_PRIMARYKEY".
  if (e.errcode === 2067 || e.errcode === 1555) return true;
  if (e.code === "SQLITE_CONSTRAINT_UNIQUE" || e.code === "SQLITE_CONSTRAINT_PRIMARYKEY") return true;
  return typeof e.message === "string" && /UNIQUE constraint failed/.test(e.message);
}
