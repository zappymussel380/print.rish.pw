import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSetting, putSetting, run, sql } from "@print/db";
import { useTestDatabase } from "@print/db/testing";

const root = mkdtempSync(join(tmpdir(), "shop-backup-"));
process.env.SESSION_SECRET = "test-secret-please-ignore-0123456789abcdef";
process.env.UPLOAD_DIR = join(root, "uploads");
process.env.PDF_DIR = join(root, "pdfs");
process.env.DATABASE_PATH = join(root, "db", "print.sqlite");

const { collect, readTar, tarHeader, tarStream, TarFormatError } = await import("@/lib/tar");
const backup = await import("@/lib/backup");

afterAll(() => rmSync(root, { recursive: true, force: true }));

const UUID_A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const UUID_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const enc = new TextEncoder();

function streamOf(bytes: Uint8Array, chunk = 777): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}
const bytesOf = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

async function entriesOf(stream: ReadableStream<Uint8Array>) {
  const out: Record<string, Uint8Array> = {};
  await readTar(stream, async (entry, body) => {
    out[entry.name] = await collect(body, entry.size, 1 << 30);
  });
  return out;
}

describe("tar", () => {
  it("round-trips files of any size, names over 100 characters and empty files", async () => {
    const big = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => i % 251);
    const long = `files/${"d".repeat(90)}/${"n".repeat(60)}.bin`;
    const tar = await bytesOf(
      tarStream([
        { name: "a.json", size: 2, body: () => [enc.encode("{}")] as unknown as AsyncIterable<Uint8Array> },
        { name: "empty", size: 0, body: () => [] as unknown as AsyncIterable<Uint8Array> },
        { name: long, size: big.length, body: () => [big.subarray(0, 1000), big.subarray(1000)] as unknown as AsyncIterable<Uint8Array> },
      ]),
    );
    expect(tar.length % 512).toBe(0);
    const got = await entriesOf(streamOf(tar));
    expect(Object.keys(got)).toEqual(["a.json", "empty", long]);
    expect(new TextDecoder().decode(got["a.json"])).toBe("{}");
    expect(got.empty!.length).toBe(0);
    expect(Buffer.compare(Buffer.from(got[long]!), Buffer.from(big))).toBe(0);
  });

  it("is readable by GNU tar", async () => {
    const tar = await bytesOf(tarStream([{ name: "dir/hello.txt", size: 5, body: () => [enc.encode("hello")] as unknown as AsyncIterable<Uint8Array> }]));
    const file = join(root, "gnu.tar");
    await writeFile(file, tar);
    const proc = Bun.spawnSync(["tar", "-xOf", file, "dir/hello.txt"]);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toBe("hello");
  });

  it("refuses a file that isn't an archive, and one cut short", async () => {
    await expect(entriesOf(streamOf(enc.encode("x".repeat(2048))))).rejects.toBeInstanceOf(TarFormatError);
    const header = tarHeader("f", 4096);
    await expect(entriesOf(streamOf(new Uint8Array([...header, ...new Uint8Array(1000)])))).rejects.toBeInstanceOf(TarFormatError);
  });

  it("refuses an entry that changes size while it's read", async () => {
    const stream = tarStream([{ name: "f", size: 10, body: () => [enc.encode("short")] as unknown as AsyncIterable<Uint8Array> }]);
    await expect(bytesOf(stream)).rejects.toThrow(/changed size/);
  });
});

describe("full backup", () => {
  beforeEach(async () => {
    useTestDatabase();
    rmSync(join(root, "uploads"), { recursive: true, force: true });
    rmSync(join(root, "pdfs"), { recursive: true, force: true });
    rmSync(join(root, "db"), { recursive: true, force: true });
    await mkdir(join(root, "uploads", "thumbs"), { recursive: true });
    await mkdir(join(root, "uploads", "showcase"), { recursive: true });
    await mkdir(join(root, "pdfs"), { recursive: true });
    await mkdir(join(root, "db"), { recursive: true });
    await writeFile(join(root, "uploads", `${UUID_A}.stl`), "solid part");
    await writeFile(join(root, "uploads", "thumbs", `${UUID_A}.png`), "png");
    await writeFile(join(root, "uploads", "showcase", `${UUID_B}.jpg`), "jpg");
    await writeFile(join(root, "uploads", "notes.txt"), "not a shop file");
    await mkdir(join(root, "uploads", "tmp"), { recursive: true });
    await writeFile(join(root, "uploads", "tmp", `${UUID_B}.stl`), "half an upload");
  });

  it("lists only the files the shop itself makes", async () => {
    const names = (await backup.listFiles()).map((f) => f.archiveName).sort();
    expect(names).toEqual([`files/uploads/${UUID_A}.stl`, `files/uploads/showcase/${UUID_B}.jpg`, `files/uploads/thumbs/${UUID_A}.png`]);
  });

  it("parses part and section choices, dropping unknown ones", () => {
    expect(backup.parseParts(null)).toEqual([...backup.PARTS]);
    expect(backup.parseParts("files,bogus,database,files")).toEqual(["files", "database"]);
    expect(backup.parseSections("pricing,nope")).toEqual(["pricing"]);
    expect(backup.parseSections(null)).toBeUndefined();
    expect(backup.effectiveParts(["settings", "presets", "database", "files"])).toEqual(["database", "files"]);
  });

  it("bundles everything with the manifest first, and no secrets", async () => {
    const { sealSecret } = await import("@/lib/secret-box");
    await putSetting("shipping", { enabled: true, email: "api@shop.test", passwordSealed: sealSecret("s3cret", "shiprocket-password"), pickupPincode: "411001" });
    await putSetting("pricing", { setupFeePaise: 9900 });
    await putSetting("faq", { custom: [{ id: "c1", q: "Ship?", a: "Yes." }], hidden: [] });
    const got = await entriesOf(await backup.archiveStream(["settings", "presets", "database", "files"]));
    const names = Object.keys(got);
    expect(names[0]).toBe("manifest.json");
    expect(names).toContain("settings.json");
    expect(names).toContain("database.sqlite");
    expect(names).toContain(`files/uploads/${UUID_A}.stl`);
    expect(names).not.toContain("files/uploads/notes.txt");
    const manifest = JSON.parse(new TextDecoder().decode(got["manifest.json"]));
    expect(manifest).toMatchObject({ format: "print-shop-backup", parts: ["settings", "presets", "database", "files"], files: { count: 3 } });
    expect(new TextDecoder().decode(got["database.sqlite"]!.subarray(0, 15))).toBe("SQLite format 3");
    const settings = JSON.parse(new TextDecoder().decode(got["settings.json"]));
    expect(settings.sections.shipping.passwordSealed).toBe("");
    expect(new TextDecoder().decode(got["settings.json"])).not.toContain("s3cret");
    // The snapshot made for the download is gone afterwards.
    expect((await readdir(join(root, "db", "restore"))).filter((n) => n.startsWith("snapshot-"))).toEqual([]);
  });

  it("restores the chosen sections of a bundle and nothing else", async () => {
    await putSetting("pricing", { setupFeePaise: 9900 });
    await putSetting("faq", { custom: [{ id: "c1", q: "Ship?", a: "Yes." }], hidden: [] });
    const tar = await bytesOf(await backup.archiveStream(["settings", "files"]));

    await putSetting("pricing", { setupFeePaise: 100 });
    await putSetting("faq", { custom: [], hidden: [] });
    const report = await backup.restoreArchive(streamOf(tar), { parts: ["settings"], sections: ["pricing"] });
    expect(report.settings?.restored).toEqual(["Rates"]);
    expect(report.files).toBeNull();
    expect(((await getSetting("pricing")) as { setupFeePaise: number } | null)?.setupFeePaise).toBe(9900);
    expect(((await getSetting("faq")) as { custom: unknown[] } | null)?.custom).toEqual([]);
  });

  it("puts files back, leaving identical ones alone and refusing names the shop doesn't make", async () => {
    const tar = await bytesOf(await backup.archiveStream(["files"]));
    rmSync(join(root, "uploads", `${UUID_A}.stl`));
    const report = await backup.restoreArchive(streamOf(tar), { parts: ["files"] });
    expect(report.files).toEqual({ restored: 1, unchanged: 2, skipped: 0 });
    expect(await readFile(join(root, "uploads", `${UUID_A}.stl`), "utf8")).toBe("solid part");

    // A crafted bundle: a path outside the shop's folders is never written.
    const manifest = enc.encode(JSON.stringify({ format: "print-shop-backup", version: 1, parts: ["files"] }));
    const evil = enc.encode("pwned");
    const crafted = await bytesOf(
      tarStream([
        { name: "manifest.json", size: manifest.length, body: () => [manifest] as unknown as AsyncIterable<Uint8Array> },
        { name: "files/uploads/../../escape.stl", size: evil.length, body: () => [evil] as unknown as AsyncIterable<Uint8Array> },
        { name: "files/uploads/thumbs/../../x.png", size: evil.length, body: () => [evil] as unknown as AsyncIterable<Uint8Array> },
        { name: "files/pdfs/evil.sh", size: evil.length, body: () => [evil] as unknown as AsyncIterable<Uint8Array> },
      ]),
    );
    const bad = await backup.restoreArchive(streamOf(crafted), { parts: ["files"] });
    expect(bad.files).toEqual({ restored: 0, unchanged: 0, skipped: 3 });
    expect(await stat(join(root, "escape.stl")).catch(() => null)).toBeNull();
  });

  it("refuses a bundle without the parts asked for, or without a manifest", async () => {
    const tar = await bytesOf(await backup.archiveStream(["files"]));
    await expect(backup.restoreArchive(streamOf(tar), { parts: ["database"] })).rejects.toThrow(/doesn't have: database/);
    const noManifest = await bytesOf(tarStream([{ name: "x", size: 1, body: () => [enc.encode("x")] as unknown as AsyncIterable<Uint8Array> }]));
    await expect(backup.restoreArchive(streamOf(noManifest), { parts: ["files"] })).rejects.toThrow(/no manifest/);
  });

  it("restores the database in place, keeping the one it replaces, and refuses one that isn't SQLite", async () => {
    run(sql`INSERT INTO "AppSetting" ("key", "value", "updatedAt") VALUES ('marker', '"before"', 1)`);
    const tar = await bytesOf(await backup.archiveStream(["database"]));
    run(sql`UPDATE "AppSetting" SET "value" = '"after"' WHERE "key" = 'marker'`);

    const report = await backup.restoreArchive(streamOf(tar), { parts: ["database"] });
    expect(report.database?.keptAs).toMatch(/^before-restore-/);
    expect(await getSetting("marker")).toBe("before");
    expect((await readdir(join(root, "db", "backups"))).length).toBe(1);
    // Nothing left behind in the work folder.
    expect(await readdir(join(root, "db", "restore"))).toEqual([]);

    await expect(backup.restoreDatabaseFile(streamOf(enc.encode("definitely not sqlite")), 21)).rejects.toThrow(/isn't a database/);
    expect(await readdir(join(root, "db", "restore"))).toEqual([]);
    expect(await getSetting("marker")).toBe("before");
  });

  it("restores a lone database download", async () => {
    run(sql`INSERT INTO "AppSetting" ("key", "value", "updatedAt") VALUES ('marker', '"before"', 1)`);
    const { stream } = await backup.databaseStream();
    const bytes = await bytesOf(stream);
    run(sql`DELETE FROM "AppSetting" WHERE "key" = 'marker'`);
    const report = await backup.restoreDatabaseFile(streamOf(bytes), bytes.length);
    expect(report.database?.tables.AppSetting).toBeGreaterThan(0);
    expect(await getSetting("marker")).toBe("before");
  });

  it("summarises what a backup would hold", async () => {
    const summary = await backup.backupSummary();
    expect(summary.files).toEqual({ count: 3, bytes: "solid part".length + 3 + 3 });
    expect(summary.sections.length).toBe(9);
  });
});
