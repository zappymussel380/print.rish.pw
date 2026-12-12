import { requireAdminApi } from "@/lib/api-util";
import { backupSummary, restoreStatus } from "@/lib/backup";
import { hasBackupUnlock } from "@/lib/session";

/** Admin: what a backup would hold right now, and the last database restore. */
export async function GET() {
  const auth = await requireAdminApi();
  if (auth) return auth;
  const [summary, status, unlocked] = await Promise.all([backupSummary(), restoreStatus(), hasBackupUnlock()]);
  return Response.json({ summary, status, unlocked }, { headers: { "Cache-Control": "no-store" } });
}
