import { sql } from "./db";

/** UploadedModel is on no quotation (Prisma's `items: { none: {} }`).
 *  A fragment for a query whose FROM is "UploadedModel". */
export const modelNotQuoted = sql`NOT EXISTS (SELECT 1 FROM "QuotationItem" WHERE "QuotationItem"."modelId" = "UploadedModel"."id")`;

/** UploadedModel is on at least one quotation (`items: { some: {} }`). */
export const modelQuoted = sql`EXISTS (SELECT 1 FROM "QuotationItem" WHERE "QuotationItem"."modelId" = "UploadedModel"."id")`;
