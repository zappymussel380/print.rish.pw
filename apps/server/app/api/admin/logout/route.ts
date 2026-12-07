import { jsonError, requireAdminApi } from "@/lib/api-util";
import { assertSameOrigin } from "@/lib/security";
import { destroyAdminSession } from "@/lib/session";

export async function POST(request: Request) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  if (!assertSameOrigin(request)) return jsonError(403, "CSRF", "Cross-origin request rejected");
  await destroyAdminSession();
  return Response.json({ ok: true });
}
