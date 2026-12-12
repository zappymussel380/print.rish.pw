import { requireAdminApi } from "@/lib/api-util";
import { printerChoices } from "@/lib/server-settings";

/** Admin: every printer OrcaSlicer ships that the shop can be set up with. */
export async function GET() {
  const auth = await requireAdminApi();
  if (auth) return auth;
  return Response.json({ printers: printerChoices() });
}
