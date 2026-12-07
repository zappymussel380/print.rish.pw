import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { closeDatabase, rawDatabase } from "./db";
import { findQuotationWithItems } from "./lookups";
import { importPgTables, PG_TABLES } from "./pg-import";
import { getSetting } from "./settings";
import { useTestDatabase } from "./testing";

beforeEach(() => useTestDatabase());
afterEach(() => closeDatabase());

// Rows shaped as Postgres json_agg renders Prisma's columns.
function exportFixture() {
  const tables = new Map<string, Record<string, unknown>[]>(PG_TABLES.map((t) => [t, []]));
  tables.get("UploadedModel")!.push({
    id: "m1", sessionId: "s1", originalName: "cube.stl", storedPath: "/data/uploads/m1.stl", thumbPath: null,
    fileHash: "a".repeat(64), sizeBytes: 684, format: "stl", defaultConfig: { material: "PLA", infill: 15 },
    sourceConfig: null, lockedConfig: null, submittedAt: null, createdAt: "2026-11-30T08:15:02.123",
  });
  tables.get("Quotation")!.push({
    id: "q1", number: "RSP-2026-0042", status: "QUOTED", customerName: "A", customerEmail: "a@example.com",
    customerPhone: "", customerCity: "Guwahati", notes: "", setupFeePaise: 5000, totalPaise: 12050,
    shippingPaise: 0, shippingPincode: null, taxPaise: 0, roundOffPaise: 0, taxRateBp: null, taxHsn: null,
    taxGstin: null, pricingSnapshot: { tax: { rate: 0.18 } }, pdfPath: null, accessToken: "tok",
    accessTokenExpiresAt: "2027-01-30T00:00:00", estimatedCompletion: null,
    createdAt: "2026-11-30T08:20:00.5", updatedAt: "2026-12-01T10:00:00",
  });
  tables.get("StatusHistory")!.push({
    id: "h1", quotationId: "q1", fromStatus: null, toStatus: "QUOTED", note: "", createdAt: "2026-11-30T08:20:00.5",
  });
  tables.get("QuotationCounter")!.push({ year: 2026, counter: 42 });
  tables.get("AppSetting")!.push({ key: "pricing", value: { rates: [1.5, 2], nested: { b: 1, a: null } }, updatedAt: "2026-12-01T00:00:00" });
  return tables;
}

describe("importPgTables", () => {
  it("imports, converts and verifies rows", async () => {
    const report = importPgTables(rawDatabase(), exportFixture());
    expect(report.find((r) => r.table === "UploadedModel")?.rows).toBe(1);
    expect(await getSetting("pricing")).toEqual({ rates: [1.5, 2], nested: { b: 1, a: null } });
    const q = await findQuotationWithItems("q1");
    expect(q?.createdAt.toISOString()).toBe("2026-11-30T08:20:00.500Z");
    expect(q?.pricingSnapshot).toEqual({ tax: { rate: 0.18 } });
  });

  it("refuses unknown columns and leaves the database empty", () => {
    const tables = exportFixture();
    tables.get("AppSetting")![0]!.legacy = 1;
    expect(() => importPgTables(rawDatabase(), tables)).toThrow(/legacy/);
    expect(rawDatabase().prepare(`SELECT count(*) AS n FROM "UploadedModel"`).all([])).toEqual([{ n: 0 }]);
  });

  it("rejects dangling references", () => {
    const tables = exportFixture();
    tables.get("StatusHistory")![0]!.quotationId = "nope";
    expect(() => importPgTables(rawDatabase(), tables)).toThrow(/Foreign key/);
  });

  it("refuses a non-empty target", () => {
    importPgTables(rawDatabase(), exportFixture());
    expect(() => importPgTables(rawDatabase(), exportFixture())).toThrow(/already has/);
  });
});
