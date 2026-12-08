import { get, sql } from "@print/db";
import { formatQuotationNumber } from "@print/shared";

/** Allocate the next sequential quotation number for the current year within a
 *  transaction, under the shop's initials: RSP-2026-0001, RSP-2026-0002, … The
 *  per-year counter row is created on demand and incremented atomically, and is
 *  shared by every prefix, so changing initials never reuses a number. */
export function nextQuotationNumber(prefix: string): string {
  const year = new Date().getFullYear();
  const row = get<{ counter: number }>(
    sql`INSERT INTO "QuotationCounter" ("year", "counter") VALUES (${year}, 1)
        ON CONFLICT ("year") DO UPDATE SET "counter" = "QuotationCounter"."counter" + 1
        RETURNING "counter"`,
  );
  if (!row) throw new Error("quotation counter returned no row");
  return formatQuotationNumber(prefix, year, row.counter);
}
