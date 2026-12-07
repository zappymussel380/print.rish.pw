import { NextResponse, type NextRequest } from "next/server";
import { db, modelNotQuoted } from "@print/db";
import { UUID_RE } from "@print/shared";
import { guardMutation, jsonError } from "@/lib/api-util";
import { RATE_LIMITS } from "@/lib/security";
import { getQuoteSessionId } from "@/lib/session";
import { modelPath, removeQuietly, thumbPath } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Remove a model from the current quote session (only if it never became
 *  part of a submitted quotation). */
export async function DELETE(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const guard = await guardMutation(request, "modelMutation", RATE_LIMITS.modelMutation);
  if (guard) return guard;

  const { id } = await ctx.params;
  if (!UUID_RE.test(id)) return jsonError(404, "NOT_FOUND", "Model not found in this session");
  const sessionId = await getQuoteSessionId();
  if (!sessionId) return jsonError(401, "NO_SESSION", "No quote session");

  const model = await db()
    .selectFrom("UploadedModel")
    .selectAll()
    .where("id", "=", id)
    .where("sessionId", "=", sessionId)
    .executeTakeFirst();
  if (!model) return jsonError(404, "NOT_FOUND", "Model not found in this session");
  const deleted = await db()
    .deleteFrom("UploadedModel")
    .where("id", "=", model.id)
    .where("sessionId", "=", sessionId)
    .where(modelNotQuoted)
    .executeTakeFirst();
  if (Number(deleted.numDeletedRows) === 0) {
    return jsonError(409, "IN_QUOTATION", "Model already belongs to a submitted quotation");
  }

  await removeQuietly(modelPath(model.id, model.format));
  await removeQuietly(thumbPath(model.id));

  return NextResponse.json({ deleted: true });
}
