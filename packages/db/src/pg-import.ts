/**
 * One-time import of the Postgres-era data into a freshly migrated SQLite file.
 *
 * Input is a directory holding one `<Table>.json` per application table, each a
 * JSON array of rows exactly as Postgres's `json_agg` renders them (see
 * scripts/pg-export.sh). Queue state (BullMQ) and Redis keys are not carried
 * over: deploy while the queue is idle.
 *
 * Every row is written in one transaction, then read back through the normal
 * driver conversions and compared column by column with its source, so a value
 * that would not survive the trip (a timestamp, a JSON document, a decimal)
 * fails the import rather than the first page that reads it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATE_COLUMNS, JSON_COLUMNS, type Database } from "./sqlite";

/** Parents before children, so the order also reads naturally in the report. */
export const PG_TABLES = [
  "UploadedModel",
  "SliceResult",
  "Quotation",
  "QuotationItem",
  "StatusHistory",
  "QuotationCounter",
  "AppSetting",
  "SlicerProfileUpload",
] as const;

type Row = Record<string, unknown>;

export interface ImportReport {
  table: string;
  rows: number;
}

/** Prisma's `timestamp(3) without time zone` holds UTC wall time with no offset. */
function parseTimestamp(table: string, column: string, value: unknown): Date {
  if (typeof value !== "string") throw new Error(`${table}.${column}: expected a timestamp string, got ${typeof value}`);
  const iso = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(value) ? value : `${value}Z`;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error(`${table}.${column}: unparseable timestamp ${value}`);
  return at;
}

/** Stable JSON text for comparing documents regardless of key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Row)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function toSqlite(table: string, column: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (DATE_COLUMNS.has(column)) return parseTimestamp(table, column, value);
  if (JSON_COLUMNS.has(column)) return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object") throw new Error(`${table}.${column}: unexpected structured value`);
  return value;
}

function same(column: string, source: unknown, stored: unknown): boolean {
  if (source === null || source === undefined) return stored === null || stored === undefined;
  if (DATE_COLUMNS.has(column)) return stored instanceof Date && stored.getTime() === parseTimestamp("", column, source).getTime();
  if (JSON_COLUMNS.has(column)) return canonical(stored) === canonical(source);
  if (typeof source === "boolean") return stored === (source ? 1 : 0);
  if (typeof source === "number") return typeof stored === "number" && Math.abs(stored - source) < 1e-9;
  return stored === source;
}

function columnsOf(database: Database, table: string): { names: Set<string>; key: string } {
  const info = database.prepare(`PRAGMA table_info("${table}")`).all([]) as { name: string; pk: number }[];
  const key = info.find((c) => c.pk === 1)?.name;
  if (!key) throw new Error(`${table} has no primary key`);
  return { names: new Set(info.map((c) => c.name)), key };
}

export function readPgExport(dir: string): Map<string, Row[]> {
  const tables = new Map<string, Row[]>();
  for (const table of PG_TABLES) {
    const rows = JSON.parse(readFileSync(join(dir, `${table}.json`), "utf8")) as unknown;
    if (!Array.isArray(rows)) throw new Error(`${table}.json is not a JSON array`);
    tables.set(table, rows as Row[]);
  }
  return tables;
}

/**
 * Write every exported row into `database` (already migrated, application
 * tables empty) and verify it. Throws, leaving the database unchanged, on any
 * unknown column, constraint violation, or value that does not read back equal.
 */
export function importPgTables(database: Database, tables: Map<string, Row[]>): ImportReport[] {
  for (const table of PG_TABLES) {
    const [{ n }] = database.prepare(`SELECT count(*) AS n FROM "${table}"`).all([]) as [{ n: number }];
    if (n > 0) throw new Error(`Refusing to import: ${table} already has ${n} row(s)`);
  }

  // Foreign keys are checked once, after every table is in, so row order within
  // a table (e.g. models referenced by items exported later) cannot matter.
  database.exec("PRAGMA foreign_keys = OFF");
  database.exec("BEGIN IMMEDIATE");
  try {
    const report: ImportReport[] = [];
    for (const table of PG_TABLES) {
      const rows = tables.get(table) ?? [];
      const { names, key } = columnsOf(database, table);
      for (const row of rows) {
        const unknown = Object.keys(row).filter((c) => !names.has(c));
        if (unknown.length > 0) throw new Error(`${table}: source column(s) ${unknown.join(", ")} have no SQLite column`);
        const columns = Object.keys(row);
        database
          .prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
          .run(columns.map((c) => toSqlite(table, c, row[c])));
      }

      const stored = new Map(
        (database.prepare(`SELECT * FROM "${table}"`).all([]) as Row[]).map((r) => [String(r[key]), r]),
      );
      if (stored.size !== rows.length) throw new Error(`${table}: wrote ${rows.length} row(s), found ${stored.size}`);
      for (const row of rows) {
        const back = stored.get(String(row[key]));
        if (!back) throw new Error(`${table} ${String(row[key])}: missing after import`);
        for (const column of Object.keys(row)) {
          if (!same(column, row[column], back[column])) {
            throw new Error(`${table} ${String(row[key])}.${column}: value changed in import`);
          }
        }
      }
      report.push({ table, rows: rows.length });
    }

    const violations = database.prepare("PRAGMA foreign_key_check").all([]) as Row[];
    if (violations.length > 0) {
      throw new Error(`Foreign key violations after import: ${JSON.stringify(violations.slice(0, 5))}`);
    }
    database.exec("COMMIT");
    return report;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  } finally {
    database.exec("PRAGMA foreign_keys = ON");
  }
}
