/**
 * Put a database backup back into the live database, while the API and worker
 * keep running.
 *
 * The backup (a VACUUM INTO snapshot, as Settings → Backup or `migrate backup`
 * makes) is checked, brought to this install's schema with the same
 * migrations, and then every table's rows are replaced in ONE write
 * transaction: other connections see the old shop or the restored one, never
 * a mix. The database being replaced is kept first (VACUUM INTO) in
 * <db dir>/backups, newest KEEP_REPLACED only.
 *
 * Swapping the file itself would need every process stopped (they hold it
 * open); rows can be replaced under them instead.
 *
 * Left as they are, because they're this running install's state rather than
 * the shop's data: the job queue (`jobs`), locks/counters/rate limits (`kv`,
 * `kv_zset`) and `schema_migrations`.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { databasePath, rawDatabase } from "./db";
import { migrate } from "./migrate";
import { openDatabase, type Database } from "./sqlite";

export const LIVE_STATE_TABLES: ReadonlySet<string> = new Set(["schema_migrations", "jobs", "kv", "kv_zset"]);
/** Tables a database must have to be one of this shop's. */
const REQUIRED_TABLES = ["UploadedModel", "SliceResult", "Quotation", "AppSetting", "schema_migrations"];
export const KEEP_REPLACED = 5;

export class RestoreRejected extends Error {}

export interface DatabaseRestoreReport {
  /** Rows now in each restored table. */
  tables: Record<string, number>;
  /** The replaced database, kept in the backups folder (file name). */
  keptAs: string;
  /** Migrations applied to the backup to bring it to this install's schema. */
  migrated: string[];
}

export const backupsDir = (): string => join(dirname(databasePath()), "backups");

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

function tableNames(db: Database, schema = "main"): string[] {
  return db
    .prepare(`SELECT "name" FROM ${ident(schema)}.sqlite_master WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY "name"`)
    .all()
    .map((r) => String(r.name));
}

function columns(db: Database, table: string, schema = "main"): string[] {
  return db
    .prepare(`SELECT "name" FROM pragma_table_info(?, ?) ORDER BY "cid"`)
    .all([table, schema])
    .map((r) => String(r.name));
}

/** Tables in an order where each comes before every table it references. */
function parentsFirst(db: Database, tables: string[]): string[] {
  const refs = new Map(
    tables.map((t) => [
      t,
      new Set(
        db
          .prepare(`SELECT "table" FROM pragma_foreign_key_list(?)`)
          .all([t])
          .map((r) => String(r.table))
          .filter((p) => p !== t && tables.includes(p)),
      ),
    ]),
  );
  const out: string[] = [];
  while (out.length < tables.length) {
    const next = tables.find((t) => !out.includes(t) && [...refs.get(t)!].every((p) => out.includes(p)));
    if (!next) throw new Error("foreign keys form a cycle; can't order the restore");
    out.push(next);
  }
  return out;
}

/**
 * Check a backup file and bring it to this install's schema. It is modified in
 * place (migrations), so pass a private copy. Throws RestoreRejected when it
 * isn't usable.
 */
export function prepareBackup(path: string): { migrated: string[] } {
  let staged: Database;
  try {
    staged = openDatabase(path);
  } catch {
    throw new RestoreRejected("That file isn't a database backup.");
  }
  try {
    let check: unknown;
    try {
      check = staged.prepare("PRAGMA integrity_check").all()[0]?.integrity_check;
    } catch {
      throw new RestoreRejected("That file isn't a database backup.");
    }
    if (check !== "ok") throw new RestoreRejected("That database backup is damaged (it failed SQLite's integrity check).");
    const present = new Set(tableNames(staged));
    if (!REQUIRED_TABLES.every((t) => present.has(t))) {
      throw new RestoreRejected("That database isn't one of this shop's.");
    }
    const live = new Map(
      rawDatabase()
        .prepare(`SELECT "name", "checksum" FROM "schema_migrations"`)
        .all()
        .map((r) => [String(r.name), String(r.checksum)]),
    );
    for (const row of staged.prepare(`SELECT "name", "checksum" FROM "schema_migrations"`).all()) {
      if (live.get(String(row.name)) !== String(row.checksum)) {
        throw new RestoreRejected("That database was made by a newer or different version of the shop. Update this install first.");
      }
    }
    let migrated: string[];
    try {
      migrated = migrate(staged).applied;
    } catch (error) {
      throw new RestoreRejected(`That database couldn't be brought up to date: ${(error as Error).message}`);
    }
    const fk = staged.prepare("PRAGMA foreign_key_check").all();
    if (fk.length > 0) throw new RestoreRejected("That database backup is inconsistent (broken references between tables).");
    return { migrated };
  } finally {
    try {
      staged.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // not a database at all: nothing to checkpoint
    }
    staged.close();
  }
}

/** Keep the live database before it's replaced, and prune old copies. */
function keepReplaced(now: Date): string {
  const dir = backupsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `before-restore-${now.toISOString().replace(/[:.]/g, "-")}.sqlite`;
  rawDatabase().prepare("VACUUM INTO ?").run([join(dir, name)]);
  // The ISO time in the name sorts oldest to newest.
  const kept = readdirSync(dir)
    .filter((f) => /^before-restore-.*\.sqlite$/.test(f))
    .sort()
    .reverse();
  for (const f of kept.slice(KEEP_REPLACED)) rmSync(join(dir, f), { force: true });
  return name;
}

/**
 * Replace the shop's data with a prepared backup (see prepareBackup). All or
 * nothing: any failure rolls back and leaves the live database as it was.
 */
export function restoreDatabase(path: string, now = new Date()): DatabaseRestoreReport {
  const { migrated } = prepareBackup(path);
  const db = rawDatabase();
  const keptAs = keepReplaced(now);
  db.prepare("ATTACH DATABASE ? AS restored").run([path]);
  try {
    const restoredTables = new Set(tableNames(db, "restored"));
    const tables = tableNames(db).filter((t) => !LIVE_STATE_TABLES.has(t));
    for (const t of tables) {
      if (!restoredTables.has(t) || columns(db, t).join("\0") !== columns(db, t, "restored").join("\0")) {
        throw new RestoreRejected(`That database's ${t} table doesn't match this install's.`);
      }
    }
    const order = parentsFirst(db, tables);
    const counts: Record<string, number> = {};
    db.exec("BEGIN IMMEDIATE");
    try {
      // References are checked once, at COMMIT, against the finished data.
      db.exec("PRAGMA defer_foreign_keys = ON");
      // Children first, so ON DELETE RESTRICT never fires on a parent.
      for (const t of [...order].reverse()) db.exec(`DELETE FROM main.${ident(t)}`);
      for (const t of order) {
        const cols = columns(db, t).map(ident).join(", ");
        counts[t] = db.prepare(`INSERT INTO main.${ident(t)} (${cols}) SELECT ${cols} FROM restored.${ident(t)}`).run().changes;
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { tables: counts, keptAs, migrated };
  } finally {
    db.exec("DETACH DATABASE restored");
  }
}
