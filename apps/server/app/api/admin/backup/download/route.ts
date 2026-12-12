import { jsonError, requireAdminApi } from "@/lib/api-util";
import {
  archiveStream,
  BackupRefused,
  databaseStream,
  parseParts,
  parseSections,
  SENSITIVE_PARTS,
  serverSettingsBackup,
} from "@/lib/backup";
import { buildBackup } from "@/lib/settings-backup";
import { hasBackupUnlock } from "@/lib/session";
import { getSiteProfile } from "@/lib/site-profile";

// The shop's day (India), as the file name shows it.
const fileDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });

function attachment(name: string, type: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Content-Type": type,
    "Content-Disposition": `attachment; filename="${name}"`,
    "Cache-Control": "no-store",
    // Streams of many gigabytes: nginx passes them through as they come.
    "X-Accel-Buffering": "no",
    ...extra,
  };
}

/**
 * Admin: download a backup. ?parts=settings,presets,server,database,files (or
 * "all"); ?sections= narrows the settings. One part comes in its own format,
 * several as a .tar bundle. The database and the files need the password
 * entered again (POST ./unlock).
 */
export async function GET(request: Request) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  const url = new URL(request.url);
  const parts = parseParts(url.searchParams.get("parts"));
  const sections = parseSections(url.searchParams.get("sections"));
  if (parts.length === 0) return jsonError(422, "NOTHING_CHOSEN", "Choose something to back up.");
  if (parts.some((p) => SENSITIVE_PARTS.includes(p)) && !(await hasBackupUnlock())) {
    return jsonError(403, "UNLOCK_REQUIRED", "Enter the admin password again to back up the database or the files.");
  }
  const profile = await getSiteProfile();
  const slug = profile.brandName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "shop";
  const day = fileDate.format(new Date());
  try {
    if (parts.length === 1 && (parts[0] === "settings" || parts[0] === "presets")) {
      const only = parts[0];
      const backup = await buildBackup(new Date(), { sections: only === "settings" ? sections : [], presets: only === "presets" });
      return new Response(JSON.stringify(backup, null, 2), {
        headers: attachment(`${slug}-${only}-${day}.json`, "application/json; charset=utf-8"),
      });
    }
    if (parts.length === 1 && parts[0] === "server") {
      return new Response(JSON.stringify(serverSettingsBackup(), null, 2), {
        headers: attachment(`${slug}-server-settings-${day}.json`, "application/json; charset=utf-8"),
      });
    }
    if (parts.length === 1 && parts[0] === "database") {
      const { stream, bytes } = await databaseStream();
      return new Response(stream, {
        headers: attachment(`${slug}-database-${day}.sqlite`, "application/vnd.sqlite3", { "Content-Length": String(bytes) }),
      });
    }
    const name = parts.length === 1 ? `${slug}-${parts[0]}-${day}.tar` : `${slug}-backup-${day}.tar`;
    return new Response(await archiveStream(parts, sections), { headers: attachment(name, "application/x-tar") });
  } catch (error) {
    if (error instanceof BackupRefused) return jsonError(507, "NO_SPACE", error.message);
    throw error;
  }
}
