import { NextResponse, type NextRequest } from "next/server";
import { db, findModel, findQuotationWithItems, modelNotQuoted, newId, transaction, type QuotationStatus } from "@print/db";
import { jsonError, readJsonBody, requireAdminApi } from "@/lib/api-util";
import { assertSameOrigin } from "@/lib/security";
import { modelPath, pdfPath, removeQuietly, thumbPath } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUSES: QuotationStatus[] = [
  "PENDING",
  "QUOTED",
  "APPROVED",
  "PRINTING",
  "COMPLETED",
  "DELIVERED",
  "CANCELLED",
];
const TERMINAL_STATUSES = new Set<QuotationStatus>(["COMPLETED", "DELIVERED", "CANCELLED"]);

/** Update a quotation's status, recording the transition in StatusHistory. */
export async function PATCH(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  if (!assertSameOrigin(request)) return jsonError(403, "CSRF", "Cross-origin request rejected");
  const { id } = await ctx.params;

  const parsedBody = await readJsonBody(request, 8 * 1024);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.value;
  const status = (body as { status?: unknown })?.status as QuotationStatus;
  const note =
    typeof (body as { note?: unknown })?.note === "string"
      ? (body as { note: string }).note.trim().slice(0, 2000)
      : "";
  if (!STATUSES.includes(status)) {
    return jsonError(422, "BAD_STATUS", "Unknown status");
  }

  const current = await db().selectFrom("Quotation").select("status").where("id", "=", id).executeTakeFirst();
  if (!current) return jsonError(404, "NOT_FOUND", "Quotation not found");

  // A finished quotation can't be reopened. Retention is allowed to purge its
  // model files after the age threshold; permitting a concurrent reopen would
  // make it impossible to establish a safe file-lifetime boundary. Moving
  // between finished statuses (Completed → Delivered, or fixing a misclick)
  // keeps it finished, and the updatedAt bump only delays the purge.
  if (TERMINAL_STATUSES.has(current.status) && !TERMINAL_STATUSES.has(status)) {
    return jsonError(409, "TERMINAL_STATUS", "A finished quotation cannot be reopened");
  }

  if (current.status !== status) {
    const transitioned = await transaction(async (tx) => {
      // Claim the exact state observed above. Without this predicate, two admin
      // requests can both read a non-terminal status, then a stale request can
      // overwrite a concurrently committed terminal status and reopen an order
      // whose retained files are already eligible for deletion.
      const now = new Date();
      const claimed = await tx
        .updateTable("Quotation")
        .set({ status, updatedAt: now })
        .where("id", "=", id)
        .where("status", "=", current.status)
        .executeTakeFirst();
      if (Number(claimed.numUpdatedRows) !== 1) return false;

      await tx
        .insertInto("StatusHistory")
        .values({ id: newId(), quotationId: id, fromStatus: current.status, toStatus: status, note, createdAt: now })
        .execute();
      return true;
    });
    if (!transitioned) {
      return jsonError(
        409,
        "STATUS_CONFLICT",
        "Quotation status changed concurrently. Refresh and try again",
      );
    }
  }
  return NextResponse.json({ id, status });
}

/** Delete a quotation and its cascade, plus the PDF and any model files no
 *  longer referenced by another quotation. */
export async function DELETE(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  if (!assertSameOrigin(request)) return jsonError(403, "CSRF", "Cross-origin request rejected");
  const { id } = await ctx.params;

  const quotation = await findQuotationWithItems(id);
  if (!quotation) return jsonError(404, "NOT_FOUND", "Quotation not found");

  const modelIds = [...new Set(quotation.items.map((i) => i.modelId))];

  await db().deleteFrom("Quotation").where("id", "=", id).execute(); // cascades items + history
  await removeQuietly(pdfPath(quotation.number));

  for (const modelId of modelIds) {
    const model = await findModel(modelId);
    if (!model) continue;
    // Claim deletion atomically before touching files. A concurrent checkout
    // that attached this model after the quotation delete wins the race and
    // deletes nothing, so its durable model can never be unlinked underneath it.
    const deleted = await db().deleteFrom("UploadedModel").where("id", "=", modelId).where(modelNotQuoted).executeTakeFirst();
    if (Number(deleted.numDeletedRows) === 0) continue;
    await removeQuietly(modelPath(model.id, model.format));
    await removeQuietly(thumbPath(model.id));
  }

  return NextResponse.json({ deleted: true });
}
