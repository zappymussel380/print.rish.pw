import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "./sqlite";

/** Source checkout location; the bundled CLI passes its own directory instead. */
export function defaultMigrationsDir(): string {
  return process.env.MIGRATIONS_DIR || fileURLToPath(new URL("../migrations/", import.meta.url));
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Apply every `NNNN_name.sql` in `dir` that is not yet recorded in
 * schema_migrations, in name order, each in its own IMMEDIATE transaction
 * (so a second migrator process waits rather than double-applying).
 * A recorded migration whose file changed is an error, not a silent skip.
 */
export function migrate(database: Database, dir: string = defaultMigrationsDir()): MigrationResult {
  database.exec(`CREATE TABLE IF NOT EXISTS "schema_migrations" (
    "name" TEXT PRIMARY KEY NOT NULL,
    "checksum" TEXT NOT NULL,
    "appliedAt" INTEGER NOT NULL
  ) STRICT`);

  const files = readdirSync(dir)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  const result: MigrationResult = { applied: [], skipped: [] };

  for (const file of files) {
    const name = file.replace(/\.sql$/, "");
    const body = readFileSync(join(dir, file), "utf8");
    const checksum = createHash("sha256").update(body).digest("hex");

    database.exec("BEGIN IMMEDIATE");
    try {
      const existing = database
        .prepare(`SELECT "checksum" FROM "schema_migrations" WHERE "name" = ?`)
        .all([name])[0] as { checksum: string } | undefined;
      if (existing) {
        if (existing.checksum !== checksum) {
          throw new Error(`Migration ${name} was edited after it was applied (checksum mismatch)`);
        }
        database.exec("COMMIT");
        result.skipped.push(name);
        continue;
      }
      database.exec(body);
      database
        .prepare(`INSERT INTO "schema_migrations" ("name", "checksum", "appliedAt") VALUES (?, ?, ?)`)
        .run([name, checksum, Date.now()]);
      database.exec("COMMIT");
      result.applied.push(name);
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // already rolled back by SQLite
      }
      throw error;
    }
  }
  return result;
}
