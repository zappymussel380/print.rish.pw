/**
 * `node migrate.mjs [migrationsDir]` — apply pending migrations to
 * DATABASE_PATH. Bundled to a single file (see package.json "build:cli") so the
 * migrate container needs nothing but Node and the .sql files.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { databasePath } from "./db";
import { defaultMigrationsDir, migrate } from "./migrate";
import { openDatabase } from "./sqlite";

const path = databasePath();
mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
const database = openDatabase(path);
try {
  const result = migrate(database, process.argv[2] || defaultMigrationsDir());
  for (const name of result.applied) console.log(`[migrate] applied ${name}`);
  console.log(`[migrate] ${result.applied.length} applied, ${result.skipped.length} already present`);
} finally {
  database.close();
}
