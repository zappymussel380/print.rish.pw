import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { all, closeDatabase, get, rawDatabase, sql, useDatabase } from "./db";
import * as kv from "./kv";
import { migrate } from "./migrate";
import { backupsDir, KEEP_REPLACED, restoreDatabase, RestoreRejected } from "./restore";
import { getSetting, putSetting } from "./settings";
import { openDatabase } from "./sqlite";
import { insertItem, insertQuotation } from "./testing";

let dir: string;
const savedPath = process.env.DATABASE_PATH;

/** A snapshot of the live database, as the backup download makes it. */
function snapshot(name: string): string {
  const path = join(dir, name);
  rawDatabase().prepare("VACUUM INTO ?").run([path]);
  return path;
}
const count = (table: string) => get<{ n: number }>(sql`SELECT count(*) AS "n" FROM ${sql.id(table)}`)!.n;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restore-"));
  process.env.DATABASE_PATH = join(dir, "print.sqlite");
  useDatabase(process.env.DATABASE_PATH);
  migrate(rawDatabase());
});
afterEach(() => {
  closeDatabase();
  rmSync(dir, { recursive: true, force: true });
  if (savedPath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = savedPath;
});

describe("restoreDatabase", () => {
  it("puts the backup's data back, keeps the replaced database and leaves live state alone", async () => {
    await putSetting("pricing", { setupFeePaise: 100 });
    const first = await insertItem();
    const backup = snapshot("backup.sqlite");

    // The shop moves on after the backup.
    await putSetting("pricing", { setupFeePaise: 999 });
    await insertItem();
    await insertQuotation();
    kv.kvSet("lock:backup-restore", "me", { ttlMs: 60_000 });

    const report = restoreDatabase(backup);

    expect(all<{ id: string }>(sql`SELECT "id" FROM "QuotationItem"`).map((r) => r.id)).toEqual([first.id]);
    expect(count("Quotation")).toBe(1);
    expect(count("UploadedModel")).toBe(1);
    expect(await getSetting("pricing")).toEqual({ setupFeePaise: 100 });
    expect(report.tables.Quotation).toBe(1);
    expect(report.migrated).toEqual([]);
    // The running install's lock survived.
    expect(kv.kvGet("lock:backup-restore")).toBe("me");
    // The replaced database was kept, with the later rows in it.
    expect(report.keptAs).toMatch(/^before-restore-.*\.sqlite$/);
    const kept = openDatabase(join(backupsDir(), report.keptAs), { readonly: true });
    expect(kept.prepare(`SELECT count(*) AS n FROM "Quotation"`).all()[0]!.n).toBe(3);
    kept.close();
  });

  it("refuses a newer or different schema, another app's database and a damaged file, changing nothing", async () => {
    await insertItem();

    const newer = snapshot("newer.sqlite");
    const n = openDatabase(newer);
    n.prepare(`INSERT INTO "schema_migrations" ("name", "checksum", "appliedAt") VALUES ('9999_future', 'x', 0)`).run();
    n.close();
    expect(() => restoreDatabase(newer)).toThrow(/newer or different version/);

    const edited = snapshot("edited.sqlite");
    const e = openDatabase(edited);
    e.prepare(`UPDATE "schema_migrations" SET "checksum" = 'other'`).run();
    e.close();
    expect(() => restoreDatabase(edited)).toThrow(/newer or different version/);

    const other = join(dir, "other.sqlite");
    const o = openDatabase(other);
    o.exec(`CREATE TABLE "notes" ("id" TEXT)`);
    o.close();
    expect(() => restoreDatabase(other)).toThrow(/isn't one of this shop's/);

    const junk = join(dir, "junk.sqlite");
    writeFileSync(junk, "SQLite format 3\0" + "x".repeat(4000));
    expect(() => restoreDatabase(junk)).toThrow(RestoreRejected);

    expect(count("Quotation")).toBe(1);
    expect(count("QuotationItem")).toBe(1);
  });

  it("refuses a backup whose rows break a reference", async () => {
    await insertItem();
    const backup = snapshot("broken.sqlite");
    const b = openDatabase(backup);
    b.exec("PRAGMA foreign_keys = OFF");
    b.exec(`DELETE FROM "Quotation"`);
    b.close();
    expect(() => restoreDatabase(backup)).toThrow(/inconsistent/);
    expect(count("Quotation")).toBe(1);
  });

  it(`keeps only the ${KEEP_REPLACED} newest replaced databases`, () => {
    const backup = snapshot("backup.sqlite");
    for (let i = 0; i < KEEP_REPLACED + 2; i++) {
      const copy = join(dir, `copy-${i}.sqlite`);
      copyFileSync(backup, copy);
      restoreDatabase(copy, new Date(Date.UTC(2026, 0, 1, 0, 0, i)));
    }
    const kept = readdirSync(backupsDir()).filter((f) => f.endsWith(".sqlite"));
    expect(kept.length).toBe(KEEP_REPLACED);
    expect(existsSync(join(backupsDir(), "before-restore-2026-01-01T00-00-00-000Z.sqlite"))).toBe(false);
    expect(existsSync(join(backupsDir(), `before-restore-2026-01-01T00-00-0${KEEP_REPLACED + 1}-000Z.sqlite`))).toBe(true);
  });
});
