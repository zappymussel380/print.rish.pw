import { assertBodySize, jsonError, readJsonBody, requireAdminApi } from "@/lib/api-util";
import {
  BackupRefused,
  MAX_RESTORE_BYTES,
  parseParts,
  parseSections,
  restoreArchive,
  restoreDatabaseFile,
  restoreServerFile,
  restoreStatus,
  effectiveParts,
  SENSITIVE_PARTS,
} from "@/lib/backup";
import { assertSameOrigin, withLock } from "@/lib/security";
import { BackupRejected, restoreBackup } from "@/lib/settings-backup";
import { hasBackupUnlock } from "@/lib/session";

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const KINDS = ["archive", "database", "settings", "server"] as const;

/**
 * Admin: restore a backup file, streamed. ?kind= says what the file is:
 * archive (a .tar bundle; ?parts= and ?sections= pick what to put back),
 * database (a .sqlite), settings or server (.json). Restoring the database or
 * the files needs the password entered again (POST ./unlock).
 */
export async function PUT(request: Request) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  if (!assertSameOrigin(request)) return jsonError(403, "CSRF", "Cross-origin request rejected");
  const url = new URL(request.url);
  const kind = url.searchParams.get("kind") as (typeof KINDS)[number];
  if (!KINDS.includes(kind)) return jsonError(422, "BAD_KIND", "Say what kind of backup this is.");
  const parts =
    kind === "archive" ? effectiveParts(parseParts(url.searchParams.get("parts"))) : kind === "database" ? (["database"] as const) : [];
  const sections = parseSections(url.searchParams.get("sections"));
  if (kind === "archive" && parts.length === 0) return jsonError(422, "NOTHING_CHOSEN", "Choose something to restore.");
  if (parts.some((p) => SENSITIVE_PARTS.includes(p)) && !(await hasBackupUnlock())) {
    return jsonError(403, "UNLOCK_REQUIRED", "Enter the admin password again to restore the database or the files.");
  }
  const tooBig = assertBodySize(request, kind === "settings" || kind === "server" ? MAX_JSON_BYTES : MAX_RESTORE_BYTES);
  if (tooBig) return tooBig;
  const pending = await restoreStatus();
  if (pending.state === "queued" || pending.state === "running") {
    return jsonError(409, "RESTORE_RUNNING", "A database restore is already under way; wait for the shop to restart.");
  }

  try {
    if (kind === "settings" || kind === "server") {
      const body = await readJsonBody(request, MAX_JSON_BYTES);
      if (!body.ok) return body.response;
      if (kind === "server") return Response.json(await restoreServerFile(body.value));
      const report = await restoreBackup(body.value, {
        sections,
        presets: url.searchParams.get("presets") !== "0",
      });
      return Response.json({ settings: report, server: { restored: false, skipped: null }, files: null, databaseQueued: false });
    }
    if (!request.body) return jsonError(400, "EMPTY_BODY", "Request body is empty.");
    const body = request.body;
    const length = Number(request.headers.get("content-length") ?? "") || null;
    // One restore at a time: two would interleave files and race the database.
    const result = await withLock(
      "backup-restore",
      () => (kind === "database" ? restoreDatabaseFile(body, length) : restoreArchive(body, { parts, sections })),
      { leaseMs: 6 * 3600_000, waitMs: 0 },
    );
    if (result === null) return jsonError(409, "RESTORE_RUNNING", "Another restore is running; wait for it to finish.");
    return Response.json(result);
  } catch (error) {
    if (error instanceof BackupRejected) return jsonError(422, "BAD_BACKUP", error.message);
    if (error instanceof BackupRefused) return jsonError(507, "NO_SPACE", error.message);
    throw error;
  }
}
