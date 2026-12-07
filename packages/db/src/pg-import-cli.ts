/**
 * `bun src/pg-import-cli.ts <exportDir>` — import a Postgres export
 * (scripts/pg-export.sh) into DATABASE_PATH, which the migrate step must
 * already have created.
 */
import { existsSync } from "node:fs";
import { databasePath } from "./db";
import { importPgTables, readPgExport } from "./pg-import";
import { openDatabase } from "./sqlite";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node pg-import.mjs <exportDir>");
  process.exit(64);
}
const path = databasePath();
if (!existsSync(path)) {
  console.error(`[pg-import] ${path} does not exist; run the migrate step first`);
  process.exit(66);
}
const database = openDatabase(path);
try {
  const report = importPgTables(database, readPgExport(dir));
  for (const { table, rows } of report) console.log(`[pg-import] ${table}: ${rows} row(s) imported and verified`);
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
} finally {
  database.close();
}
