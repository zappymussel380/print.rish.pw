import { get, modelNotQuoted, run, sql, type UploadedModel } from "@print/db";
import { UUID_RE } from "@print/shared";
import { guardMutation, jsonError } from "@/lib/api-util";
import { RATE_LIMITS } from "@/lib/security";
import { getQuoteSessionId } from "@/lib/session";
import { modelPath, removeQuietly, thumbPath } from "@/lib/storage";

/** Remove a model from the current quote session (only if it never became
 *  part of a submitted quotation). */
export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await guardMutation(request, "modelMutation", RATE_LIMITS.modelMutation);
  if (guard) return guard;

  const { id } = await ctx.params;
  if (!UUID_RE.test(id)) return jsonError(404, "NOT_FOUND", "Model not found in this session");
  const sessionId = await getQuoteSessionId();
  if (!sessionId) return jsonError(401, "NO_SESSION", "No quote session");

  const model = get<UploadedModel>(sql`SELECT * FROM "UploadedModel" WHERE "id" = ${id} AND "sessionId" = ${sessionId}`);
  if (!model) return jsonError(404, "NOT_FOUND", "Model not found in this session");
  const deleted = run(
    sql`DELETE FROM "UploadedModel" WHERE "id" = ${model.id} AND "sessionId" = ${sessionId} AND ${modelNotQuoted}`,
  );
  if (deleted.changes === 0) {
    return jsonError(409, "IN_QUOTATION", "Model already belongs to a submitted quotation");
  }

  await removeQuietly(modelPath(model.id, model.format));
  await removeQuietly(thumbPath(model.id));

  return Response.json({ deleted: true });
}
