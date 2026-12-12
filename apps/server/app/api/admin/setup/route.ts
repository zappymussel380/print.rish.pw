import { jsonError, requireAdminApi } from "@/lib/api-util";
import { assertSameOrigin } from "@/lib/security";
import { markSetupDone } from "@/lib/setup-wizard";

/** Admin: the setup tour is finished (or skipped); stop offering it. */
export async function POST(request: Request) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  if (!assertSameOrigin(request)) return jsonError(403, "CSRF", "Cross-origin request rejected");
  await markSetupDone();
  return Response.json({ ok: true });
}
