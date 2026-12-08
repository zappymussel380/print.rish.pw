/** Single-row lookups used across routes. All return null (not undefined) when
 *  the row is missing, like Prisma's findUnique/findFirst did. */
import { all, get, sql } from "./db";
import type { Quotation, QuotationItem, SliceResult, UploadedModel } from "./schema";

export function findModel(id: string): UploadedModel | null {
  return get<UploadedModel>(sql`SELECT * FROM "UploadedModel" WHERE "id" = ${id}`) ?? null;
}

/** A model only if it belongs to `sessionId`. */
export function findSessionModel(id: string, sessionId: string): UploadedModel | null {
  return get<UploadedModel>(sql`SELECT * FROM "UploadedModel" WHERE "id" = ${id} AND "sessionId" = ${sessionId}`) ?? null;
}

export function findSlice(id: string): SliceResult | null {
  return get<SliceResult>(sql`SELECT * FROM "SliceResult" WHERE "id" = ${id}`) ?? null;
}

/** The slice cache row for a file + settings key (unique). */
export function findSliceByKey(fileHash: string, settingsKey: string): SliceResult | null {
  return get<SliceResult>(sql`SELECT * FROM "SliceResult" WHERE "fileHash" = ${fileHash} AND "settingsKey" = ${settingsKey}`) ?? null;
}

export function findQuotationByNumber(number: string): Quotation | null {
  return get<Quotation>(sql`SELECT * FROM "Quotation" WHERE "number" = ${number}`) ?? null;
}

export function findQuotation(id: string): Quotation | null {
  return get<Quotation>(sql`SELECT * FROM "Quotation" WHERE "id" = ${id}`) ?? null;
}

export type QuotationItemWithRefs = QuotationItem & { model: UploadedModel; sliceResult: SliceResult };
export type QuotationWithItems = Quotation & { items: QuotationItem[] };
export type QuotationWithItemRefs = Quotation & { items: QuotationItemWithRefs[] };

/** Items of the given quotations in insertion order (Prisma's include order). */
function itemsFor(quotationIds: string[]): Map<string, QuotationItem[]> {
  const byQuotation = new Map<string, QuotationItem[]>(quotationIds.map((id) => [id, []]));
  if (quotationIds.length === 0) return byQuotation;
  const rows = all<QuotationItem>(sql`SELECT * FROM "QuotationItem" WHERE "quotationId" IN ${sql.in(quotationIds)} ORDER BY rowid`);
  for (const row of rows) byQuotation.get(row.quotationId)?.push(row);
  return byQuotation;
}

/** One quotation with its items (`include: { items: true }`). */
export function findQuotationWithItems(id: string): QuotationWithItems | null {
  const quotation = findQuotation(id);
  if (!quotation) return null;
  return { ...quotation, items: (itemsFor([quotation.id])).get(quotation.id) ?? [] };
}

/** One quotation with items, each with its model and slice result
 *  (`include: { items: { include: { model: true, sliceResult: true } } }`). */
export function findQuotationWithItemRefs(where: { id: string } | { number: string }): QuotationWithItemRefs | null {
  const quotation = "id" in where ? findQuotation(where.id) : findQuotationByNumber(where.number);
  if (!quotation) return null;
  const items = (itemsFor([quotation.id])).get(quotation.id) ?? [];
  const modelIds = [...new Set(items.map((i) => i.modelId))];
  const sliceIds = [...new Set(items.map((i) => i.sliceResultId))];
  const models = all<UploadedModel>(sql`SELECT * FROM "UploadedModel" WHERE "id" IN ${sql.in(modelIds)}`);
  const slices = all<SliceResult>(sql`SELECT * FROM "SliceResult" WHERE "id" IN ${sql.in(sliceIds)}`);
  const modelById = new Map(models.map((m) => [m.id, m]));
  const sliceById = new Map(slices.map((s) => [s.id, s]));
  return {
    ...quotation,
    // Foreign keys (RESTRICT) guarantee both rows exist.
    items: items.map((item) => ({ ...item, model: modelById.get(item.modelId)!, sliceResult: sliceById.get(item.sliceResultId)! })),
  };
}

/** Quotations newest first, each with its items. */
export function listQuotationsWithItems(options: { limit?: number; createdAfter?: Date } = {}): QuotationWithItems[] {
  const quotations = all<Quotation>(sql`SELECT * FROM "Quotation"
    ${options.createdAfter ? sql`WHERE "createdAt" >= ${options.createdAfter}` : sql.empty}
    ORDER BY "createdAt" DESC
    ${options.limit !== undefined ? sql`LIMIT ${options.limit}` : sql.empty}`);
  const items = itemsFor(quotations.map((q) => q.id));
  return quotations.map((q) => ({ ...q, items: items.get(q.id) ?? [] }));
}
