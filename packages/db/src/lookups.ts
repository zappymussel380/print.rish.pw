/** Single-row lookups used across routes. All return null (not undefined) when
 *  the row is missing, like Prisma's findUnique/findFirst did. */
import { db, sql } from "./db";
import type { Quotation, QuotationItem, SliceResult, UploadedModel } from "./schema";

export async function findModel(id: string): Promise<UploadedModel | null> {
  return (await db().selectFrom("UploadedModel").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

/** A model only if it belongs to `sessionId`. */
export async function findSessionModel(id: string, sessionId: string): Promise<UploadedModel | null> {
  return (
    (await db()
      .selectFrom("UploadedModel")
      .selectAll()
      .where("id", "=", id)
      .where("sessionId", "=", sessionId)
      .executeTakeFirst()) ?? null
  );
}

export async function findSlice(id: string): Promise<SliceResult | null> {
  return (await db().selectFrom("SliceResult").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

/** The slice cache row for a file + settings key (unique). */
export async function findSliceByKey(fileHash: string, settingsKey: string): Promise<SliceResult | null> {
  return (
    (await db()
      .selectFrom("SliceResult")
      .selectAll()
      .where("fileHash", "=", fileHash)
      .where("settingsKey", "=", settingsKey)
      .executeTakeFirst()) ?? null
  );
}

export async function findQuotationByNumber(number: string): Promise<Quotation | null> {
  return (await db().selectFrom("Quotation").selectAll().where("number", "=", number).executeTakeFirst()) ?? null;
}

export async function findQuotation(id: string): Promise<Quotation | null> {
  return (await db().selectFrom("Quotation").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
}

export type QuotationItemWithRefs = QuotationItem & { model: UploadedModel; sliceResult: SliceResult };
export type QuotationWithItems = Quotation & { items: QuotationItem[] };
export type QuotationWithItemRefs = Quotation & { items: QuotationItemWithRefs[] };

/** Items of the given quotations in insertion order (Prisma's include order). */
async function itemsFor(quotationIds: string[]): Promise<Map<string, QuotationItem[]>> {
  const byQuotation = new Map<string, QuotationItem[]>(quotationIds.map((id) => [id, []]));
  if (quotationIds.length === 0) return byQuotation;
  const rows = await db()
    .selectFrom("QuotationItem")
    .selectAll()
    .where("quotationId", "in", quotationIds)
    .orderBy(sql`rowid`)
    .execute();
  for (const row of rows) byQuotation.get(row.quotationId)?.push(row);
  return byQuotation;
}

/** One quotation with its items (`include: { items: true }`). */
export async function findQuotationWithItems(id: string): Promise<QuotationWithItems | null> {
  const quotation = await findQuotation(id);
  if (!quotation) return null;
  return { ...quotation, items: (await itemsFor([quotation.id])).get(quotation.id) ?? [] };
}

/** One quotation with items, each with its model and slice result
 *  (`include: { items: { include: { model: true, sliceResult: true } } }`). */
export async function findQuotationWithItemRefs(where: { id: string } | { number: string }): Promise<QuotationWithItemRefs | null> {
  const quotation = "id" in where ? await findQuotation(where.id) : await findQuotationByNumber(where.number);
  if (!quotation) return null;
  const items = (await itemsFor([quotation.id])).get(quotation.id) ?? [];
  const modelIds = [...new Set(items.map((i) => i.modelId))];
  const sliceIds = [...new Set(items.map((i) => i.sliceResultId))];
  const models = modelIds.length
    ? await db().selectFrom("UploadedModel").selectAll().where("id", "in", modelIds).execute()
    : [];
  const slices = sliceIds.length
    ? await db().selectFrom("SliceResult").selectAll().where("id", "in", sliceIds).execute()
    : [];
  const modelById = new Map(models.map((m) => [m.id, m]));
  const sliceById = new Map(slices.map((s) => [s.id, s]));
  return {
    ...quotation,
    // Foreign keys (RESTRICT) guarantee both rows exist.
    items: items.map((item) => ({ ...item, model: modelById.get(item.modelId)!, sliceResult: sliceById.get(item.sliceResultId)! })),
  };
}

/** Quotations newest first, each with its items. */
export async function listQuotationsWithItems(options: { limit?: number; createdAfter?: Date } = {}): Promise<QuotationWithItems[]> {
  let query = db().selectFrom("Quotation").selectAll().orderBy("createdAt", "desc");
  if (options.createdAfter) query = query.where("createdAt", ">=", options.createdAfter);
  if (options.limit !== undefined) query = query.limit(options.limit);
  const quotations = await query.execute();
  const items = await itemsFor(quotations.map((q) => q.id));
  return quotations.map((q) => ({ ...q, items: items.get(q.id) ?? [] }));
}
