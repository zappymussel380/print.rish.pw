/**
 * Admin → Settings → Backup: everything the shop holds, as one bundle or part
 * by part.
 *
 *   settings  the shop's settings, section by section (settings-backup.ts)
 *   presets   the OrcaSlicer presets uploaded in admin
 *   database  a consistent snapshot of the whole SQLite database (quotations,
 *             customers, the slice cache, and the settings and presets too)
 *   files     customer models, thumbnails, quotation PDFs, showcase photos
 *
 * One part downloads in its own format (settings/presets as JSON, the
 * database as .sqlite, files as .tar); several, or all, as a .tar bundle that
 * starts with manifest.json. A bundle can be restored whole or part by part.
 *
 * A database restore replaces the shop's data in the live database in one
 * transaction (@print/db/restore): the API and worker keep running, and the
 * database it replaces is kept in <db dir>/backups. Secrets are never in any
 * part (the database holds only their sealed form, which only this install's
 * SESSION_SECRET opens).
 *
 * Ported from mokshmridul's PR #218 (Print Farm), with the database restore
 * done in place instead of by a root service.
 */
import { createWriteStream } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { databasePath, run, sql } from "@print/db";
import { restoreDatabase, RestoreRejected, type DatabaseRestoreReport } from "@print/db/restore";
import { QUOTATION_NUMBER_RE, RECENT_PRINT_PHOTO_EXTS } from "@print/shared";
import { logger } from "./logger";
import {
  BackupRejected,
  buildBackup,
  isBackupSection,
  restoreBackup,
  SECTION_NAMES,
  type BackupSection,
  type RestoreReport,
} from "./settings-backup";
import { collect, readTar, tarStream, TarFormatError, type TarEntrySource } from "./tar";
import { pdfRoot, uploadRoot } from "./storage";

export const PARTS = ["settings", "presets", "database", "files"] as const;
export type BackupPart = (typeof PARTS)[number];
export const isBackupPart = (v: string): v is BackupPart => (PARTS as readonly string[]).includes(v);
/** Parts holding customer data: downloading or restoring them asks for the
 *  admin password again (POST /api/admin/backup/unlock). */
export const SENSITIVE_PARTS: readonly BackupPart[] = ["database", "files"];

export const ARCHIVE_FORMAT = "print-shop-backup";
export const ARCHIVE_VERSION = 1;
/** The biggest restore upload accepted (docker/proxy/nginx.conf matches). */
export const MAX_RESTORE_BYTES = 10 * 1024 ** 3;

export interface Manifest {
  format: typeof ARCHIVE_FORMAT;
  version: number;
  createdAt: string;
  parts: BackupPart[];
  sections: BackupSection[];
  presets: number;
  database: { bytes: number } | null;
  files: { count: number; bytes: number } | null;
}

export class BackupRefused extends Error {}

// -------------------------------------------------------------- selection

/** Parse "settings,database" style lists, dropping anything unknown. */
export function parseParts(value: string | null): BackupPart[] {
  if (!value || value === "all") return [...PARTS];
  return [...new Set(value.split(",").map((v) => v.trim()).filter(isBackupPart))];
}

export function parseSections(value: string | null): BackupSection[] | undefined {
  if (value === null || value === "all") return undefined;
  return [...new Set(value.split(",").map((v) => v.trim()).filter(isBackupSection))];
}

/** The database carries the settings and presets: restoring it replaces
 *  them, so they're never restored from the same bundle on top. */
export function effectiveParts(parts: readonly BackupPart[]): BackupPart[] {
  return parts.includes("database") ? parts.filter((p) => p !== "settings" && p !== "presets") : [...parts];
}

// --------------------------------------------------------------- database

/** Snapshots and incoming restores, beside the database so they never cross
 *  filesystems. Private to the API's user. */
const workDir = () => join(dirname(databasePath()), "restore");

/** A consistent snapshot of the live database (VACUUM INTO). The caller
 *  removes it. */
export async function snapshotDatabase(): Promise<{ path: string; bytes: number }> {
  const dir = workDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `snapshot-${process.pid}-${Date.now()}.sqlite`);
  const current = await stat(databasePath()).catch(() => null);
  await requireFreeSpace(dir, (current?.size ?? 0) * 1.1 + 64 * 1024 ** 2, "snapshot the database");
  run(sql`VACUUM INTO ${path}`);
  await chmod(path, 0o600);
  return { path, bytes: (await stat(path)).size };
}

async function requireFreeSpace(dir: string, bytes: number, what: string): Promise<void> {
  const fs = await statfs(dir);
  const free = fs.bavail * fs.bsize;
  if (free < bytes) {
    throw new BackupRefused(`There isn't enough free disk space to ${what} (${gb(bytes)} needed, ${gb(free)} free).`);
  }
}

const gb = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);

// ------------------------------------------------------------------ files

/** Where each kind of customer file lives, and the names it may have: the
 *  same rules storage.ts names them by, so a restore can only ever write a
 *  file the shop itself could have written. */
const PHOTO = RECENT_PRINT_PHOTO_EXTS.join("|");
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const FILE_KINDS = [
  { prefix: "files/uploads/", dir: () => uploadRoot(), name: new RegExp(`^${UUID}\\.(stl|3mf|obj|amf|step)$`) },
  { prefix: "files/uploads/thumbs/", dir: () => join(uploadRoot(), "thumbs"), name: new RegExp(`^${UUID}\\.png$`) },
  { prefix: "files/uploads/showcase/", dir: () => join(uploadRoot(), "showcase"), name: new RegExp(`^${UUID}\\.(${PHOTO})$`) },
  { prefix: "files/pdfs/", dir: () => pdfRoot(), name: { test: (n: string) => n.endsWith(".pdf") && QUOTATION_NUMBER_RE.test(n.slice(0, -4)) } },
] as const;

interface StoredFile {
  archiveName: string;
  path: string;
  size: number;
  mtime: Date;
}

export async function listFiles(): Promise<StoredFile[]> {
  const out: StoredFile[] = [];
  for (const kind of FILE_KINDS) {
    const dir = kind.dir();
    const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of names) {
      if (!entry.isFile() || !kind.name.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const info = await stat(path).catch(() => null);
      if (!info) continue; // deleted meanwhile
      out.push({ archiveName: `${kind.prefix}${entry.name}`, path, size: info.size, mtime: info.mtime });
    }
  }
  return out;
}

/** Where a restored file goes, or null if the name isn't one the shop makes. */
function restoredFilePath(archiveName: string): string | null {
  // Longest prefix first: "files/uploads/thumbs/" before "files/uploads/".
  const kind = [...FILE_KINDS].sort((a, b) => b.prefix.length - a.prefix.length).find((k) => archiveName.startsWith(k.prefix));
  if (!kind) return null;
  const name = archiveName.slice(kind.prefix.length);
  if (name.includes("/") || !kind.name.test(name)) return null;
  return join(kind.dir(), name);
}

// ---------------------------------------------------------------- summary

export interface BackupSummary {
  sections: { key: BackupSection; saved: boolean }[];
  presets: number;
  database: { bytes: number };
  files: { count: number; bytes: number };
}

export async function backupSummary(): Promise<BackupSummary> {
  const settings = await buildBackup();
  const files = await listFiles();
  const db = await stat(databasePath()).catch(() => null);
  const wal = await stat(`${databasePath()}-wal`).catch(() => null);
  return {
    sections: SECTION_NAMES.map((key) => ({ key, saved: Object.hasOwn(settings.sections, key) })),
    presets: settings.presets.length,
    database: { bytes: (db?.size ?? 0) + (wal?.size ?? 0) },
    files: { count: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) },
  };
}

// --------------------------------------------------------------- download

const jsonBytes = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

function bytesEntry(name: string, bytes: Uint8Array, mtime: Date): TarEntrySource {
  return { name, size: bytes.length, mtime, body: () => [bytes] as unknown as AsyncIterable<Uint8Array> };
}

async function* fileChunks(path: string, size: number): AsyncGenerator<Uint8Array> {
  const handle = await open(path, "r");
  try {
    const buffer = new Uint8Array(1 << 20);
    let left = size;
    while (left > 0) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, left));
      if (bytesRead === 0) throw new Error(`${path} shrank while it was being backed up`);
      left -= bytesRead;
      yield buffer.slice(0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}

/**
 * A .tar bundle of the given parts, streamed: manifest.json first (so a
 * restore can show what's inside from the first few kilobytes), then
 * settings.json, database.sqlite and the files.
 */
export async function archiveStream(parts: readonly BackupPart[], sections?: readonly BackupSection[]): Promise<ReadableStream<Uint8Array>> {
  const now = new Date();
  const wantSettings = parts.includes("settings");
  const wantPresets = parts.includes("presets");
  const settings =
    wantSettings || wantPresets
      ? await buildBackup(now, { sections: wantSettings ? sections : [], presets: wantPresets })
      : null;
  const snapshot = parts.includes("database") ? await snapshotDatabase() : null;
  const files = parts.includes("files") ? await listFiles() : [];
  const manifest: Manifest = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    createdAt: now.toISOString(),
    parts: PARTS.filter((p) => parts.includes(p)),
    sections: settings ? (Object.keys(settings.sections) as BackupSection[]) : [],
    presets: settings?.presets.length ?? 0,
    database: snapshot ? { bytes: snapshot.bytes } : null,
    files: parts.includes("files") ? { count: files.length, bytes: files.reduce((s, f) => s + f.size, 0) } : null,
  };

  async function* entries(): AsyncGenerator<TarEntrySource> {
    try {
      yield bytesEntry("manifest.json", jsonBytes(manifest), now);
      if (settings) yield bytesEntry("settings.json", jsonBytes(settings), now);
      if (snapshot) {
        yield { name: "database.sqlite", size: snapshot.bytes, mtime: now, body: () => fileChunks(snapshot.path, snapshot.bytes) };
      }
      for (const file of files) {
        // A file deleted or rewritten since the listing (a retention sweep, a
        // regenerated PDF) is left out rather than failing the whole backup.
        const info = await stat(file.path).catch(() => null);
        if (!info || info.size !== file.size) continue;
        yield { name: file.archiveName, size: file.size, mtime: file.mtime, body: () => fileChunks(file.path, file.size) };
      }
    } finally {
      if (snapshot) await unlink(snapshot.path).catch(() => {});
    }
  }
  return tarStream(entries());
}

/** Just the database: the snapshot streamed, then removed. */
export async function databaseStream(): Promise<{ stream: ReadableStream<Uint8Array>; bytes: number }> {
  const snapshot = await snapshotDatabase();
  async function* chunks() {
    try {
      yield* fileChunks(snapshot.path, snapshot.bytes);
    } finally {
      await unlink(snapshot.path).catch(() => {});
    }
  }
  const iterator = chunks();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
  return { stream, bytes: snapshot.bytes };
}

// ---------------------------------------------------------------- restore

export interface FullRestoreReport {
  settings: RestoreReport | null;
  files: { restored: number; unchanged: number; skipped: number } | null;
  database: DatabaseRestoreReport | null;
}

const SQLITE_MAGIC = new TextEncoder().encode("SQLite format 3\0");

/** Stream an uploaded database into a private file, checking it is SQLite at
 *  all (restoreDatabase runs the full checks). Returns its path. */
async function receiveDatabase(chunks: AsyncIterable<Uint8Array>, size: number | null): Promise<string> {
  const dir = workDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (size !== null) await requireFreeSpace(dir, size * 2.1 + 64 * 1024 ** 2, "restore that database");
  const path = join(dir, `incoming-${process.pid}-${Date.now()}.sqlite`);
  const out = createWriteStream(path, { mode: 0o600 });
  let written = 0;
  let head = new Uint8Array(0);
  try {
    for await (const chunk of chunks) {
      if (head.length < 16) head = new Uint8Array([...head, ...chunk.subarray(0, 16 - head.length)]);
      written += chunk.length;
      if (written > MAX_RESTORE_BYTES) throw new BackupRejected("That database is larger than a restore accepts.");
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } catch (error) {
    out.destroy();
    await removeDatabaseFile(path);
    throw error;
  }
  if (head.length < 16 || !SQLITE_MAGIC.every((b, i) => head[i] === b)) {
    await removeDatabaseFile(path);
    throw new BackupRejected("That file isn't a database backup.");
  }
  return path;
}

async function removeDatabaseFile(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(`${path}${suffix}`, { force: true });
}

/** Put a received database in place (see @print/db/restore), then remove it. */
function applyDatabase(path: string): DatabaseRestoreReport {
  try {
    const report = restoreDatabase(path);
    logger.info({ tables: report.tables, keptAs: report.keptAs, migrated: report.migrated }, "database restored from a backup");
    return report;
  } catch (error) {
    if (error instanceof RestoreRejected) throw new BackupRejected(error.message);
    throw error;
  }
}

/** Write one restored file in place (temp + rename), refusing to grow the
 *  disk past its last 256 MB. Returns false when it was already identical. */
async function receiveFile(path: string, chunks: AsyncIterable<Uint8Array>, size: number): Promise<boolean> {
  const existing = await stat(path).catch(() => null);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await requireFreeSpace(dirname(path), size + 256 * 1024 ** 2, "restore the files");
  const tmp = `${path}.restore-${process.pid}`;
  const out = createWriteStream(tmp, { mode: 0o600 });
  try {
    for await (const chunk of chunks) if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } catch (error) {
    out.destroy();
    await unlink(tmp).catch(() => {});
    throw error;
  }
  if (existing && existing.size === size) {
    const [a, b] = await Promise.all([readFile(path), readFile(tmp)]);
    if (Buffer.compare(a, b) === 0) {
      await unlink(tmp);
      return false;
    }
  }
  await rename(tmp, path);
  return true;
}

export interface RestoreChoice {
  parts: readonly BackupPart[];
  sections?: readonly BackupSection[];
}

/**
 * Restore the chosen parts of a .tar bundle, streamed. The manifest must come
 * first. Files are put back as they arrive; the database and the settings
 * once the archive has been read through, the database first.
 */
export async function restoreArchive(stream: ReadableStream<Uint8Array>, choice: RestoreChoice): Promise<FullRestoreReport> {
  const parts = effectiveParts(choice.parts);
  const report: FullRestoreReport = { settings: null, files: null, database: null };
  let manifest: Manifest | null = null;
  let settingsJson: unknown = null;
  let dbFile: string | null = null;
  const files = { restored: 0, unchanged: 0, skipped: 0 };

  try {
    try {
      await readTar(stream, async (entry, body) => {
        if (!manifest) {
          if (entry.name !== "manifest.json") throw new BackupRejected("That isn't a backup bundle from this shop (it has no manifest).");
          const parsed = JSON.parse(new TextDecoder().decode(await collect(body, entry.size, 64 * 1024))) as Manifest;
          if (parsed?.format !== ARCHIVE_FORMAT) throw new BackupRejected("That isn't a backup bundle from this shop.");
          if (!(parsed.version >= 1)) throw new BackupRejected("That backup bundle's version isn't one this install knows.");
          if (parsed.version > ARCHIVE_VERSION) {
            throw new BackupRejected("That bundle was made by a newer version of the shop. Update this install first, then restore it.");
          }
          const has = Array.isArray(parsed.parts) ? parsed.parts : [];
          const missing = parts.filter((p) => !has.includes(p));
          if (missing.length) throw new BackupRejected(`That bundle doesn't have: ${missing.join(", ")}.`);
          manifest = parsed;
          return;
        }
        if (entry.name === "settings.json") {
          if (parts.includes("settings") || parts.includes("presets")) {
            settingsJson = JSON.parse(new TextDecoder().decode(await collect(body, entry.size, 16 * 1024 * 1024)));
          }
          return;
        }
        if (entry.name === "database.sqlite") {
          if (parts.includes("database") && !dbFile) dbFile = await receiveDatabase(body, entry.size);
          return;
        }
        if (entry.name.startsWith("files/")) {
          if (!parts.includes("files")) return;
          const path = restoredFilePath(entry.name);
          if (!path) {
            files.skipped += 1;
            return;
          }
          if (await receiveFile(path, body, entry.size)) files.restored += 1;
          else files.unchanged += 1;
        }
      });
    } catch (error) {
      if (error instanceof TarFormatError) throw new BackupRejected(error.message);
      if (error instanceof SyntaxError) throw new BackupRejected("A part of that bundle is damaged.");
      throw error;
    }
    if (!manifest) throw new BackupRejected("That backup bundle is empty.");

    if (parts.includes("database")) {
      if (!dbFile) throw new BackupRejected("That bundle's database is missing.");
      report.database = applyDatabase(dbFile);
    }
    if (parts.includes("settings") || parts.includes("presets")) {
      report.settings = settingsJson
        ? await restoreBackup(settingsJson, {
            sections: parts.includes("settings") ? choice.sections : [],
            presets: parts.includes("presets"),
          })
        : null;
    }
    if (parts.includes("files")) report.files = files;
    return report;
  } finally {
    if (dbFile) await removeDatabaseFile(dbFile);
  }
}

/** Restore a lone .sqlite snapshot (a database download, or `migrate backup`). */
export async function restoreDatabaseFile(stream: ReadableStream<Uint8Array>, size: number | null): Promise<FullRestoreReport> {
  const path = await receiveDatabase(stream as unknown as AsyncIterable<Uint8Array>, size);
  try {
    return { settings: null, files: null, database: applyDatabase(path) };
  } finally {
    await removeDatabaseFile(path);
  }
}
