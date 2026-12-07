import type { ExpressionBuilder } from "kysely";
import type { DB } from "./schema";

/** UploadedModel is on no quotation (Prisma's `items: { none: {} }`). */
export function modelNotQuoted(eb: ExpressionBuilder<DB, "UploadedModel">) {
  return eb.not(
    eb.exists(eb.selectFrom("QuotationItem").select("QuotationItem.id").whereRef("QuotationItem.modelId", "=", "UploadedModel.id")),
  );
}

/** UploadedModel is on at least one quotation (`items: { some: {} }`). */
export function modelQuoted(eb: ExpressionBuilder<DB, "UploadedModel">) {
  return eb.exists(eb.selectFrom("QuotationItem").select("QuotationItem.id").whereRef("QuotationItem.modelId", "=", "UploadedModel.id"));
}
