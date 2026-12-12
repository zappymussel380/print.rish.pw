/**
 * Test support: a fresh, migrated in-memory database per test, plus row
 * factories with valid defaults so a test only spells out what it asserts on.
 *
 *   beforeEach(() => useTestDatabase());
 */
import { all, closeDatabase, get, insertReturning, json, newId, rawDatabase, sql, useDatabase } from "./db";
import { migrate } from "./migrate";
import type {
  Quotation,
  QuotationItem,
  SliceResult,
  SlicerProfileUpload,
  UploadedModel,
} from "./schema";

export function useTestDatabase(): void {
  closeDatabase();
  useDatabase(":memory:");
  migrate(rawDatabase());
}

const hash = (seed: string) => seed.padEnd(64, "0").slice(0, 64).replace(/[^0-9a-f]/g, "a");

export async function insertModel(values: Partial<UploadedModel> = {}): Promise<UploadedModel> {
  const id = values.id ?? newId();
  return insertReturning("UploadedModel", {
      id,
      sessionId: newId(),
      originalName: "part.stl",
      storedPath: `/data/uploads/${id}.stl`,
      fileHash: hash(id.replace(/-/g, "")),
      sizeBytes: 1024,
      format: "stl",
      ...values,
  });
}

export async function insertSlice(values: Partial<SliceResult> = {}): Promise<SliceResult> {
  const id = values.id ?? newId();
  return insertReturning("SliceResult", {
      id,
      attemptId: newId(),
      fileHash: hash(id.replace(/-/g, "")),
      settingsKey: `key-${id}`,
      settingsJson: json({}),
      slicerVersion: "test",
      ...values,
  });
}

let quotationSeq = 0;
export async function insertQuotation(values: Partial<Quotation> = {}): Promise<Quotation> {
  quotationSeq += 1;
  return insertReturning("Quotation", {
      id: newId(),
      number: `TEST-${String(quotationSeq).padStart(5, "0")}`,
      customerName: "Test Customer",
      customerEmail: "customer@example.com",
      customerPhone: "9999999999",
      customerCity: "Pune",
      setupFeePaise: 0,
      totalPaise: 10_000,
      pricingSnapshot: json({}),
      accessToken: newId(),
      accessTokenExpiresAt: new Date(Date.now() + 86_400_000),
      ...values,
  });
}

/** An item linking a quotation to a model (both created when not given). */
export async function insertItem(values: Partial<QuotationItem> = {}): Promise<QuotationItem> {
  const quotationId = values.quotationId ?? (await insertQuotation()).id;
  const modelId = values.modelId ?? (await insertModel()).id;
  const sliceResultId = values.sliceResultId ?? (await insertSlice({ status: "DONE" })).id;
  return insertReturning("QuotationItem", {
      id: newId(),
      material: "PLA",
      colour: "#000000",
      layerHeightUm: 200,
      infillPct: 15,
      supports: "AUTO",
      quantity: 1,
      unitGrams: 10,
      unitPrintSeconds: 600,
      materialPaise: 100,
      electricityPaise: 10,
      maintenancePaise: 10,
      subtotalPaise: 120,
      ...values,
      quotationId,
      modelId,
      sliceResultId,
  });
}

/** Keys of every saved AppSetting, sorted. */
export async function settingKeys(): Promise<string[]> {
  return all<{ key: string }>(sql`SELECT "key" FROM "AppSetting" ORDER BY "key"`).map((r) => r.key);
}

/** Every saved setting with its write time, to prove a request wrote nothing. */
export async function settingsSnapshot(): Promise<{ key: string; value: unknown; updatedAt: number }[]> {
  const rows = all<{ key: string; value: unknown; updatedAt: Date }>(sql`SELECT * FROM "AppSetting" ORDER BY "key"`);
  return rows.map((r) => ({ key: r.key, value: r.value, updatedAt: r.updatedAt.getTime() }));
}

export async function insertProfile(
  values: Omit<Partial<SlicerProfileUpload>, "raw" | "flattened" | "meta"> & { raw: unknown; flattened?: unknown; meta?: unknown },
): Promise<SlicerProfileUpload> {
  const { raw, flattened, meta, ...rest } = values;
  return insertReturning("SlicerProfileUpload", {
      id: newId(),
      batchId: newId(),
      originalName: "preset.json",
      presetName: "Preset",
      ...rest,
      raw: json(raw),
      ...(flattened !== undefined ? { flattened: flattened === null ? null : json(flattened) } : {}),
      ...(meta !== undefined ? { meta: meta === null ? null : json(meta) } : {}),
  });
}

/** A live, test-sliced preset of the owner's in each of `slots` — what a
 *  shop needs before it sells those materials (none are built in). */
export async function insertLiveFilaments(slots: readonly string[]): Promise<void> {
  for (const slot of slots) {
    await insertProfile({ slot, status: "ACTIVE", raw: {}, meta: { presetName: `Shop ${slot}` }, presetName: `Shop ${slot}` });
  }
}

/** The most recently written setting, as `{ key, value }`. Defaults to `any` so
 *  assertions can reach into the stored document without a cast per test. */
export async function lastSavedSetting<T = any>(): Promise<{ key: string; value: T }> {
  const row = get<{ key: string; value: T }>(sql`SELECT "key", "value" FROM "AppSetting" ORDER BY "updatedAt" DESC, rowid DESC LIMIT 1`);
  if (!row) throw new Error("no setting saved");
  return row;
}
