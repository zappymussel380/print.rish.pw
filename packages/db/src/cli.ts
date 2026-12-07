/**
 * `bun src/cli.ts [migrationsDir]` — apply pending migrations to
 * DATABASE_PATH. The migrate container runs it from the server image.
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
