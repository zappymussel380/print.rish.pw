/**
 * The one place that talks to a SQLite driver.
 *
 * Runs on Node 24's built-in `node:sqlite` (while the web app is still Next on
 * Node) and on `bun:sqlite` (Bun). Both are synchronous, prepared-statement
 * APIs; this file shapes either into the small `SqliteDatabase` interface
 * Kysely's SqliteDialect expects, and owns the value conventions documented in
 * migrations/0001_init.sql:
 *
 *   - Date parameters are stored as epoch milliseconds; columns listed in
 *     DATE_COLUMNS come back as Date.
 *   - columns listed in JSON_COLUMNS hold JSON text and come back parsed. Writers
 *     must pass `json(value)` (see ./json.ts) — strings are never guessed at.
 *   - booleans are stored as 0/1, undefined as NULL.
 */
import type { SqliteDatabase, SqliteStatement } from "kysely";

export const DATE_COLUMNS = new Set([
  "createdAt",
  "updatedAt",
  "submittedAt",
  "completedAt",
  "progressUpdatedAt",
  "accessTokenExpiresAt",
  "estimatedCompletion",
  "checkedAt",
]);

export const JSON_COLUMNS = new Set([
  "defaultConfig",
  "sourceConfig",
  "lockedConfig",
  "settingsJson",
  "rawMeta",
  "pricingSnapshot",
  "value",
  "raw",
  "flattened",
  "meta",
  "data",
  "returnValue",
  "opts",
]);

export function toParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

export function fromRow(row: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (value === null || value === undefined) continue;
    if (DATE_COLUMNS.has(key) && (typeof value === "number" || typeof value === "bigint")) {
      row[key] = new Date(Number(value));
    } else if (JSON_COLUMNS.has(key) && typeof value === "string") {
      row[key] = JSON.parse(value);
    }
  }
  return row;
}

/** Minimal common surface of node:sqlite's StatementSync and bun:sqlite's Statement. */
interface NativeStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

interface NativeDatabase {
  prepare(sql: string): NativeStatement;
  exec(sql: string): void;
  close(): void;
}

/** Whether a statement yields rows. Decided from the SQL itself so it behaves
 *  the same on both drivers (node:sqlite has no `reader` flag). */
function returnsRows(sql: string): boolean {
  const head = sql.trimStart().slice(0, 10).toLowerCase();
  if (head.startsWith("select") || head.startsWith("with") || head.startsWith("pragma") || head.startsWith("values")) {
    return true;
  }
  return /\breturning\b/i.test(sql);
}

class Statement implements SqliteStatement {
  readonly reader: boolean;
  constructor(
    private readonly stmt: NativeStatement,
    sql: string,
  ) {
    this.reader = returnsRows(sql);
  }
  all(parameters: ReadonlyArray<unknown>): unknown[] {
    return this.stmt.all(...parameters.map(toParam)).map((row) => fromRow({ ...(row as object) }));
  }
  run(parameters: ReadonlyArray<unknown>) {
    return this.stmt.run(...parameters.map(toParam));
  }
  *iterate(parameters: ReadonlyArray<unknown>): IterableIterator<unknown> {
    for (const row of this.stmt.iterate(...parameters.map(toParam))) yield fromRow({ ...(row as object) });
  }
}

export class Database implements SqliteDatabase {
  constructor(readonly native: NativeDatabase) {}
  prepare(sql: string): SqliteStatement {
    return new Statement(this.native.prepare(sql), sql);
  }
  exec(sql: string): void {
    this.native.exec(sql);
  }
  close(): void {
    this.native.close();
  }
}

/**
 * Open a database file (or ":memory:") with the pragmas every process uses.
 * Module lookup goes through process.getBuiltinModule / a computed specifier so
 * bundlers (Next's build) never try to resolve a driver at build time.
 */
export function openDatabase(path: string, options: { readonly?: boolean } = {}): Database {
  let native: NativeDatabase;
  const bun = (globalThis as { Bun?: unknown }).Bun;
  if (bun) {
    const specifier = "bun:sqlite";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Database: BunDatabase } = require(specifier) as {
      Database: new (path: string, options?: { readonly?: boolean; create?: boolean; strict?: boolean }) => NativeDatabase;
    };
    native = new BunDatabase(path, { readonly: options.readonly, create: !options.readonly, strict: true });
  } else {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NativeDatabase;
    };
    native = new DatabaseSync(path, { readOnly: options.readonly });
  }
  // WAL lets the web and worker processes read while the other writes; the busy
  // timeout absorbs the short write transactions of the other process.
  native.exec("PRAGMA busy_timeout = 5000");
  if (!options.readonly && path !== ":memory:") native.exec("PRAGMA journal_mode = WAL");
  native.exec("PRAGMA synchronous = NORMAL");
  native.exec("PRAGMA foreign_keys = ON");
  return new Database(native);
}
