import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { db, findModel, findQuotation, newId, rawDatabase } from "@print/db";
import { insertItem, insertModel, insertQuotation, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@print/db")) } as typeof import("@print/db"),
  { ...(await import("./config.js")) } as typeof import("./config.js"),
] as const;

/** Retention end to end: real rows, real files, and the races it must lose. */

const DAY_MS = 86_400_000;
const state = vi.hoisted(() => ({ dir: "", pdfDir: "" }));
// Called each time a query applies the "on no quotation" filter.
const notQuoted = vi.hoisted(() => ({ calls: 0, hook: null as null | ((call: number) => void) }));

vi.mock("@print/db", async () => {
  const actual = __actual[0];
  return {
    ...actual,
    modelNotQuoted: ((eb: Parameters<typeof actual.modelNotQuoted>[0]) => {
      notQuoted.calls += 1;
      notQuoted.hook?.(notQuoted.calls);
      return actual.modelNotQuoted(eb);
    }) as typeof actual.modelNotQuoted,
  };
});

vi.mock("./config.js", async () => ({ ...__actual[1], ...(await (() => ({
  config: {
    get uploadDir() {
      return state.dir;
    },
    get pdfDir() {
      return state.pdfDir;
    },
    uploadRetentionHours: 24,
    fileRetentionDays: 365,
    quotationRetentionDays: 90,
  },
}))()) }));

const { runRetention } = await import("./retention");
const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never;
// The older model-file sweep stays out of the way, so the assertions exercise
// quotation deletion itself.
const POLICY = { uploadRetentionHours: 24, fileRetentionDays: 365, quotationRetentionDays: 90 };

beforeEach(async () => {
  useTestDatabase();
  notQuoted.calls = 0;
  notQuoted.hook = null;
  state.dir = await mkdtemp(join(tmpdir(), "print-quotation-retention-"));
  state.pdfDir = join(state.dir, "pdfs");
  await mkdir(join(state.dir, "thumbs"), { recursive: true });
  await mkdir(state.pdfDir);
});
afterEach(async () => {
  if (state.dir) await rm(state.dir, { recursive: true, force: true });
});

/** A model with its file and thumbnail on disk. */
async function modelWithFiles(contents: string) {
  const id = newId();
  const storedPath = join(state.dir, `${id}.stl`);
  const thumbPath = join(state.dir, "thumbs", `${id}.png`);
  await writeFile(storedPath, contents);
  await writeFile(thumbPath, `${contents}-thumb`);
  await insertModel({ id, storedPath, thumbPath, sizeBytes: contents.length });
  return { id, storedPath, thumbPath };
}

let quotationSeq = 0;
async function quotationWithPdf(status: "COMPLETED" | "DELIVERED" | "CANCELLED" | "PRINTING", at: Date, withPdf = true) {
  const id = newId();
  const number = `RSP-2097-${String(++quotationSeq).padStart(4, "0")}`;
  const pdfPath = withPdf ? join(state.pdfDir, `${number}.pdf`) : null;
  if (pdfPath) await writeFile(pdfPath, `${status}-pdf`);
  await insertQuotation({ id, number, status, pdfPath, createdAt: at, updatedAt: at, accessTokenExpiresAt: at });
  await db().insertInto("StatusHistory").values({ id: newId(), quotationId: id, toStatus: status, createdAt: at }).execute();
  return { id, pdfPath };
}

const exists = (path: string) => access(path).then(() => true, () => false);

describe("quotation PII retention", () => {
  it("deletes aged terminal data but preserves fresh, active, and shared records", async () => {
    const agedAt = new Date(Date.now() - 91 * DAY_MS);
    const freshAt = new Date(Date.now() - 89 * DAY_MS);

    const exclusive = await modelWithFiles("aged-exclusive-model");
    const shared = await modelWithFiles("shared-model");
    const active = await modelWithFiles("active-model");

    const aged = await quotationWithPdf("COMPLETED", agedAt);
    const agedDelivered = await quotationWithPdf("DELIVERED", agedAt, false);
    const agedCancelled = await quotationWithPdf("CANCELLED", agedAt, false);
    const fresh = await quotationWithPdf("DELIVERED", freshAt);
    const activeQuote = await quotationWithPdf("PRINTING", agedAt);

    await insertItem({ quotationId: aged.id, modelId: exclusive.id });
    await insertItem({ quotationId: aged.id, modelId: shared.id });
    await insertItem({ quotationId: fresh.id, modelId: shared.id });
    await insertItem({ quotationId: activeQuote.id, modelId: active.id });

    const report = await runRetention(log, POLICY);

    // Aged terminal quotations, with their items, history, PDF and exclusive model.
    expect(report.deletedQuotations).toBe(3);
    for (const q of [aged, agedDelivered, agedCancelled]) expect(await findQuotation(q.id)).toBeNull();
    const left = async (table: "QuotationItem" | "StatusHistory", quotationId: string) =>
      (await db().selectFrom(table).select("id").where("quotationId", "=", quotationId).execute()).length;
    expect(await left("QuotationItem", aged.id)).toBe(0);
    expect(await left("StatusHistory", aged.id)).toBe(0);
    expect(await findModel(exclusive.id)).toBeNull();
    expect(await exists(aged.pdfPath!)).toBe(false);
    expect(await exists(exclusive.storedPath)).toBe(false);
    expect(await exists(exclusive.thumbPath)).toBe(false);

    // Fresh and active quotations stay whole.
    expect((await findQuotation(fresh.id))?.status).toBe("DELIVERED");
    expect((await findQuotation(activeQuote.id))?.status).toBe("PRINTING");
    for (const q of [fresh, activeQuote]) {
      expect(await left("QuotationItem", q.id)).toBe(1);
      expect(await left("StatusHistory", q.id)).toBe(1);
      expect(await exists(q.pdfPath!)).toBe(true);
    }

    // The shared model survives, now only on the fresh quotation.
    const sharedItems = await db().selectFrom("QuotationItem").select("quotationId").where("modelId", "=", shared.id).execute();
    expect(sharedItems).toEqual([{ quotationId: fresh.id }]);
    await expect(readFile(shared.storedPath, "utf8")).resolves.toBe("shared-model");
    await expect(readFile(shared.thumbPath, "utf8")).resolves.toBe("shared-model-thumb");
    await expect(readFile(active.storedPath, "utf8")).resolves.toBe("active-model");
  });
});

describe("stale upload fence", () => {
  it("keeps a stale upload attached after the scan but before its conditional delete", async () => {
    const staleAt = new Date(Date.now() - 7 * DAY_MS);
    const raceId = "11111111-1111-4111-8111-111111111111"; // swept first (by id)
    const orphanId = "22222222-2222-4222-8222-222222222222";
    const files = async (id: string, label: string) => {
      const storedPath = join(state.dir, `${id}.stl`);
      const thumbPath = join(state.dir, "thumbs", `${id}.png`);
      await writeFile(storedPath, `${label}-model`);
      await writeFile(thumbPath, `${label}-thumb`);
      await insertModel({ id, storedPath, thumbPath, createdAt: staleAt });
      return { storedPath, thumbPath };
    };
    const race = await files(raceId, "race");
    const orphan = await files(orphanId, "orphan");
    const quotation = await insertQuotation();
    const slice = (await db().insertInto("SliceResult").values({
      id: newId(), attemptId: newId(), fileHash: "f".repeat(64), settingsKey: newId(), settingsJson: "{}", slicerVersion: "t",
    }).returning("id").executeTakeFirstOrThrow()).id;

    // Call 1 builds the stale scan; call 2 builds the race model's delete,
    // after the scan ran. Checkout attaches it right there.
    notQuoted.hook = (call) => {
      if (call !== 2) return;
      rawDatabase().exec(`INSERT INTO "QuotationItem" ("id", "quotationId", "modelId", "sliceResultId", "material", "colour",
          "layerHeightUm", "infillPct", "supports", "quantity", "unitGrams", "unitPrintSeconds", "materialPaise",
          "electricityPaise", "maintenancePaise", "subtotalPaise")
        VALUES ('${newId()}', '${quotation.id}', '${raceId}', '${slice}', 'PLA', 'black', 200, 20, 'OFF', 1, 1, 60, 10, 10, 10, 30)`);
    };

    await runRetention(log, { ...POLICY, uploadRetentionHours: 24 });

    expect(notQuoted.calls).toBeGreaterThanOrEqual(2);
    expect(await findModel(raceId)).not.toBeNull();
    await expect(readFile(race.storedPath, "utf8")).resolves.toBe("race-model");
    await expect(readFile(race.thumbPath, "utf8")).resolves.toBe("race-thumb");
    expect(await findModel(orphanId)).toBeNull();
    expect(await exists(orphan.storedPath)).toBe(false);
    expect(await exists(orphan.thumbPath)).toBe(false);
  });
});
