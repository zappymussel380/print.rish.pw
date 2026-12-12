/**
 * Admin → Settings → Backup: everything the shop holds, as one bundle or part
 * by part.
 *
 *   settings  the shop's settings, section by section (settings-backup.ts)
 *   presets   the OrcaSlicer presets uploaded in admin
 *   server    the server settings: web address, reverse proxy, printer
 *   database  a consistent snapshot of the whole SQLite database (quotations,
 *             customers, the slice cache, and the settings and presets too)
 *   files     customer models, thumbnails, quotation PDFs, showcase photos
 *
 * One part downloads in its own format (settings/presets/server as JSON, the
 * database as .sqlite, files as .tar); several, or all, as a .tar bundle that
 * starts with manifest.json. A bundle can be restored whole or part by part.
 *
 * The database can't be swapped under the running web server: a restore
 * leaves it in <db dir>/restore/ with a request file, and the container's
 * root `restore` service (docker/rootfs/.../restore-run.sh) checks it, pauses
 * the web and worker, keeps the database it replaces, puts it in place,
 * migrates it and starts them again. Secrets are never in any part.
 */
import { createWriteStream } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { databasePath, run, sql } from "@print/db";
import { QUOTATION_NUMBER_RE, RECENT_PRINT_PHOTO_EXTS } from "@print/shared";
import { logger } from "./logger";
import { readServerSettings, saveServerSettings, serverSettingsView, ServerSettingsRejected } from "./server-settings";
import {
  BackupRejected,
  buildBackup,
  isBackupSection,
  restoreBackup,
  SECTION_NAMES,
  type BackupSection,
  type BackupSelection,
  type RestoreReport,
} from "./settings-backup";
import { collect, readTar, tarStream, TarFormatError, type TarEntrySource } from "./tar";
import { pdfRoot, uploadRoot } from "./storage";

export const PARTS = ["settings", "presets", "server", "database", "files"] as const;
export type BackupPart = (typeof PARTS)[number];
export const isBackupPart = (v: string): v is BackupPart => (PARTS as readonly string[]).includes(v);
/** Parts holding customer data: downloading or restoring them asks for the
 *  admin password again (backup-unlock.ts). */
export const SENSITIVE_PARTS: readonly BackupPart[] = ["database", "files"];

export const ARCHIVE_FORMAT = "print-farm-backup";
export const ARCHIVE_VERSION = 1;
export const SERVER_FORMAT = "print-farm-server-settings";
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

// --------------------------------------------------------------- database

/** A consistent snapshot of the live database (VACUUM INTO), in the database's
 *  own directory so it never crosses filesystems. The caller removes it. */
export async function snapshotDatabase(): Promise<{ path: string; bytes: number }> {
  const dir = join(dirname(databasePath()), "restore");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `snapshot-${process.pid}-${Date.now()}.sqlite`);
  const current = await stat(databasePath()).catch(() => null);
  await requireFreeSpace(dirname(databasePath()), (current?.size ?? 0) * 1.1 + 64 * 1024 ** 2, "snapshot the database");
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
  { prefix: "files/uploads/", dir: () => uploadRoot(), name: new RegExp(`^${UUID}\\.(stl|3mf|obj|amf|step)$`, "i") },
  { prefix: "files/uploads/thumbs/", dir: () => join(uploadRoot(), "thumbs"), name: new RegExp(`^${UUID}\\.png$`, "i") },
  { prefix: "files/uploads/showcase/", dir: () => join(uploadRoot(), "showcase"), name: new RegExp(`^${UUID}\\.(${PHOTO})$`, "i") },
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
    sections: SECTION_NAMES.map((key) => ({ key, saved: key in settings.sections })),
    presets: settings.presets.length,
    database: { bytes: (db?.size ?? 0) + (wal?.size ?? 0) },
    files: { count: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) },
  };
}

// --------------------------------------------------------------- download

export function serverSettingsBackup(now = new Date()) {
  return { format: SERVER_FORMAT, version: 1, exportedAt: now.toISOString(), settings: readServerSettings() };
}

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
 * settings.json, server-settings.json, database.sqlite and the files.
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
      if (parts.includes("server")) yield bytesEntry("server-settings.json", jsonBytes(serverSettingsBackup(now)), now);
      if (snapshot) {
        yield { name: "database.sqlite", size: snapshot.bytes, mtime: now, body: () => fileChunks(snapshot.path, snapshot.bytes) };
      }
      for (const file of files) {
        // A file deleted since the listing (a retention sweep) is left out.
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
  server: { restored: boolean; skipped: string | null };
  files: { restored: number; unchanged: number; skipped: number } | null;
  /** The database is queued for the root restore service: the shop restarts. */
  databaseQueued: boolean;
}

const restoreDir = () => join(dirname(databasePath()), "restore");
const pendingDatabase = () => join(restoreDir(), "database.sqlite");
const requestFile = () => join(restoreDir(), "request");
const statusFile = () => join(restoreDir(), "status.json");
const SQLITE_MAGIC = new TextEncoder().encode("SQLite format 3\0");

/** Server settings from a backup: the sections the environment doesn't lock. */
async function restoreServer(raw: unknown): Promise<FullRestoreReport["server"]> {
  const parsed = raw as { format?: unknown; settings?: Record<string, unknown> } | null;
  if (parsed?.format !== SERVER_FORMAT || !parsed.settings || typeof parsed.settings !== "object") {
    throw new BackupRejected("That isn't a server-settings backup from this shop.");
  }
  const view = serverSettingsView();
  if (!view.editable) return { restored: false, skipped: "server settings can't be changed on this install" };
  const change: Record<string, unknown> = {};
  const locked: string[] = [];
  for (const key of ["siteAddress", "proxy", "printer"] as const) {
    if (parsed.settings[key] === undefined) continue;
    if (view.locked[key]) locked.push(key);
    else change[key] = parsed.settings[key];
  }
  if (Object.keys(change).length === 0) return { restored: false, skipped: "the container's environment sets all of them" };
  try {
    await saveServerSettings(change);
  } catch (error) {
    if (error instanceof ServerSettingsRejected) throw new BackupRejected(`Server settings: ${error.message}`);
    throw error;
  }
  return { restored: true, skipped: locked.length ? `${locked.join(", ")} come from the container's environment` : null };
}

/** Stream a database into the pending slot, checking it is SQLite at all
 *  (the root service runs the full integrity check before using it). */
async function receiveDatabase(chunks: AsyncIterable<Uint8Array>, size: number | null): Promise<void> {
  await mkdir(restoreDir(), { recursive: true, mode: 0o700 });
  if (size !== null) await requireFreeSpace(restoreDir(), size * 2.1 + 64 * 1024 ** 2, "restore that database");
  const part = `${pendingDatabase()}.part`;
  const out = createWriteStream(part, { mode: 0o600 });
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
    await unlink(part).catch(() => {});
    throw error;
  }
  if (head.length < 16 || !SQLITE_MAGIC.every((b, i) => head[i] === b)) {
    await unlink(part).catch(() => {});
    throw new BackupRejected("That file isn't a database backup.");
  }
  await rename(part, pendingDatabase());
}

/** Hand the pending database to the root restore service. */
async function queueDatabaseRestore(): Promise<void> {
  await writeFile(statusFile(), `${JSON.stringify({ state: "queued", at: new Date().toISOString() })}\n`, { mode: 0o600 });
  await writeFile(requestFile(), `${new Date().toISOString()}\n`, { mode: 0o600 });
  logger.info("database restore queued");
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

/** The database carries the settings and presets: restoring it replaces
 *  them, so they're never restored from the same bundle on top. */
export function effectiveParts(parts: readonly BackupPart[]): BackupPart[] {
  return parts.includes("database") ? parts.filter((p) => p !== "settings" && p !== "presets") : [...parts];
}

/**
 * Restore the chosen parts of a .tar bundle, streamed. The manifest must come
 * first. Settings and server settings are applied once the archive has been
 * read through; files as they arrive; the database last, handed over to the
 * root service.
 */
export async function restoreArchive(stream: ReadableStream<Uint8Array>, choice: RestoreChoice): Promise<FullRestoreReport> {
  const parts = effectiveParts(choice.parts);
  const report: FullRestoreReport = { settings: null, server: { restored: false, skipped: null }, files: null, databaseQueued: false };
  let manifest: Manifest | null = null;
  let settingsJson: unknown = null;
  let serverJson: unknown = null;
  let database = false;
  const files = { restored: 0, unchanged: 0, skipped: 0 };

  try {
    await readTar(stream, async (entry, body) => {
      if (!manifest) {
        if (entry.name !== "manifest.json") throw new BackupRejected("That isn't a backup bundle from this shop (it has no manifest).");
        const parsed = JSON.parse(new TextDecoder().decode(await collect(body, entry.size, 64 * 1024))) as Manifest;
        if (parsed?.format !== ARCHIVE_FORMAT) throw new BackupRejected("That isn't a backup bundle from this shop.");
        if (parsed.version > ARCHIVE_VERSION) {
          throw new BackupRejected("That bundle was made by a newer version of the shop. Update this install first, then restore it.");
        }
        manifest = parsed;
        const missing = parts.filter((p) => !parsed.parts.includes(p));
        if (missing.length) throw new BackupRejected(`That bundle doesn't have: ${missing.join(", ")}.`);
        return;
      }
      if (entry.name === "settings.json") {
        if (parts.includes("settings") || parts.includes("presets")) {
          settingsJson = JSON.parse(new TextDecoder().decode(await collect(body, entry.size, 16 * 1024 * 1024)));
        }
        return;
      }
      if (entry.name === "server-settings.json") {
        if (parts.includes("server")) serverJson = JSON.parse(new TextDecoder().decode(await collect(body, entry.size, 64 * 1024)));
        return;
      }
      if (entry.name === "database.sqlite") {
        if (parts.includes("database")) {
          await receiveDatabase(body, entry.size);
          database = true;
        }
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
    await unlink(pendingDatabase()).catch(() => {});
    if (error instanceof TarFormatError) throw new BackupRejected(error.message);
    if (error instanceof SyntaxError) throw new BackupRejected("A part of that bundle is damaged.");
    throw error;
  }
  if (!manifest) throw new BackupRejected("That backup bundle is empty.");

  if (parts.includes("settings") || parts.includes("presets")) {
    report.settings = settingsJson
      ? await restoreBackup(settingsJson, {
          sections: parts.includes("settings") ? choice.sections : [],
          presets: parts.includes("presets"),
        })
      : null;
  }
  if (parts.includes("server") && serverJson) report.server = await restoreServer(serverJson);
  if (parts.includes("files")) report.files = files;
  if (database) {
    await queueDatabaseRestore();
    report.databaseQueued = true;
  }
  return report;
}

/** Restore a lone .sqlite snapshot (a database download, or `print-farm backup`). */
export async function restoreDatabaseFile(stream: ReadableStream<Uint8Array>, size: number | null): Promise<FullRestoreReport> {
  await receiveDatabase(stream as unknown as AsyncIterable<Uint8Array>, size);
  await queueDatabaseRestore();
  return { settings: null, server: { restored: false, skipped: null }, files: null, databaseQueued: true };
}

export async function restoreServerFile(raw: unknown): Promise<FullRestoreReport> {
  return { settings: null, server: await restoreServer(raw), files: null, databaseQueued: false };
}

export type { BackupSelection };

export interface RestoreStatus {
  state: "idle" | "queued" | "running" | "done" | "failed";
  at?: string;
  message?: string;
}

/** Where the last database restore stands, as the root service reports it. */
export async function restoreStatus(): Promise<RestoreStatus> {
  try {
    const raw = JSON.parse(await readFile(statusFile(), "utf8")) as RestoreStatus;
    return ["queued", "running", "done", "failed"].includes(raw.state) ? raw : { state: "idle" };
  } catch {
    return { state: "idle" };
  }
}
