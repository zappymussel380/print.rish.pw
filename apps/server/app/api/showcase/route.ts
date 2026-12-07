import { toPublicRecentPrints } from "@print/shared";
import { getRecentPrints } from "@/lib/recent-prints";

/** Public: the curated showcase of recent prints, in display order. */
export async function GET() {
  const prints = await getRecentPrints();
  return Response.json(
    { prints: toPublicRecentPrints(prints) },
    { headers: { "Cache-Control": "public, max-age=30, s-maxage=30" } },
  );
}
