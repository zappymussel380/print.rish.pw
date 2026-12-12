import { requireAdminApi } from "@/lib/api-util";
import { restoreStatus } from "@/lib/backup";

/** Admin: where the last database restore stands (polled across the restart). */
export async function GET() {
  const auth = await requireAdminApi();
  if (auth) return auth;
  return Response.json(await restoreStatus(), { headers: { "Cache-Control": "no-store" } });
}
