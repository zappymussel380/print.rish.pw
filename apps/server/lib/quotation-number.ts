import type { Db } from "@print/db";
import { formatQuotationNumber } from "@print/shared";

/** Allocate the next sequential quotation number for the current year within a
 *  transaction, under the shop's initials: RSP-2026-0001, RSP-2026-0002, … The
 *  per-year counter row is created on demand and incremented atomically, and is
 *  shared by every prefix, so changing initials never reuses a number. */
export async function nextQuotationNumber(tx: Db, prefix: string): Promise<string> {
  const year = new Date().getFullYear();
  const row = await tx
    .insertInto("QuotationCounter")
    .values({ year, counter: 1 })
    .onConflict((oc) => oc.column("year").doUpdateSet((eb) => ({ counter: eb("QuotationCounter.counter", "+", 1) })))
    .returning("counter")
    .executeTakeFirstOrThrow();
  return formatQuotationNumber(prefix, year, row.counter);
}
