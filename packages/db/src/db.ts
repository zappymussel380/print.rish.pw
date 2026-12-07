import { AsyncLocalStorage } from "node:async_hooks";
import { Kysely, SqliteDialect, sql, type Transaction } from "kysely";
import type { DB } from "./schema";
import { type Database, openDatabase } from "./sqlite";

export type Db = Kysely<DB>;
export type Tx = Transaction<DB> | Kysely<DB>;

/** Default location inside the containers; overridable for dev/tests. */
export const DEFAULT_DATABASE_PATH = "/data/db/print.sqlite";

export function databasePath(): string {
  return process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH;
}

interface Handle {
  kysely: Db;
  database: Database;
}

const globalForDb = globalThis as unknown as { printDb?: Handle };

function createHandle(path: string): Handle {
  const database = openDatabase(path);
  const kysely = new Kysely<DB>({ dialect: new SqliteDialect({ database }) });
  return { kysely, database };
}

/** Active transaction for the current async context, so helper functions
 *  called inside `transaction()` automatically join it. Kysely's SQLite driver
 *  holds one connection behind a mutex: without this, a helper that used the
 *  global handle inside a transaction would wait for the mutex forever. */
const activeTx = new AsyncLocalStorage<Db>();

/** The process-wide database handle (opened lazily on first use, so importing
 *  this module during a build never touches the file system). Inside
 *  `transaction()` this returns the transaction. */
export function db(): Db {
  const tx = activeTx.getStore();
  if (tx) return tx;
  if (!globalForDb.printDb) globalForDb.printDb = createHandle(databasePath());
  return globalForDb.printDb.kysely;
}

/** Replace the process-wide handle (tests: a fresh ":memory:" database). */
export function useDatabase(path: string): Db {
  closeDatabase();
  globalForDb.printDb = createHandle(path);
  return globalForDb.printDb.kysely;
}

export function closeDatabase(): void {
  const handle = globalForDb.printDb;
  globalForDb.printDb = undefined;
  handle?.database.close();
}

/** Raw access for the migrator and maintenance (VACUUM INTO, pragmas). */
export function rawDatabase(): Database {
  db();
  return globalForDb.printDb!.database;
}

/**
 * Run `fn` in a write transaction (BEGIN IMMEDIATE: takes the write lock up
 * front, so two processes never deadlock upgrading read locks). Nested calls
 * join the outer transaction.
 *
 * Keep the body short and free of slow I/O: SQLite has one writer at a time,
 * and the driver is synchronous, so a long transaction stalls the other
 * process's writes (up to busy_timeout) and this process's other queries.
 */
export async function transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const outer = activeTx.getStore();
  if (outer) return fn(outer);
  return db()
    .connection()
    .execute(async (conn) => {
      await sql`begin immediate`.execute(conn);
      try {
        const result = await activeTx.run(conn, () => fn(conn));
        await sql`commit`.execute(conn);
        return result;
      } catch (error) {
        await sql`rollback`.execute(conn).catch(() => {});
        throw error;
      }
    });
}

/** Serialize a value for a JSON column. */
export function json(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("Value is not JSON-serializable");
  return text;
}

export function newId(): string {
  return crypto.randomUUID();
}

/** SQLite UNIQUE / PRIMARY KEY violation (Prisma's P2002). */
export function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: unknown; errcode?: unknown; message?: unknown } | null;
  if (!e) return false;
  // node:sqlite: code ERR_SQLITE_ERROR + errcode 2067 (SQLITE_CONSTRAINT_UNIQUE) / 1555 (PRIMARYKEY);
  // bun:sqlite: code "SQLITE_CONSTRAINT_UNIQUE" / "SQLITE_CONSTRAINT_PRIMARYKEY".
  if (e.errcode === 2067 || e.errcode === 1555) return true;
  if (e.code === "SQLITE_CONSTRAINT_UNIQUE" || e.code === "SQLITE_CONSTRAINT_PRIMARYKEY") return true;
  return typeof e.message === "string" && /UNIQUE constraint failed/.test(e.message);
}

export { sql };
