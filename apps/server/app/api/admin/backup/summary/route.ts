import { requireAdminApi } from "@/lib/api-util";
import { backupSummary } from "@/lib/backup";
import { hasBackupUnlock } from "@/lib/session";

/** Admin: what a backup would hold right now, and whether the password was
 *  entered again recently. */
export async function GET() {
  const auth = await requireAdminApi();
  if (auth) return auth;
  const [summary, unlocked] = await Promise.all([backupSummary(), hasBackupUnlock()]);
  return Response.json({ summary, unlocked }, { headers: { "Cache-Control": "no-store" } });
}
