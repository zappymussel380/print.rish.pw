import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { FILAMENT_SLOTS } from "@print/shared";
import { findSlice, get, sql } from "@print/db";
import { insertModel, insertSlice, useTestDatabase, insertLiveFilaments } from "@print/db/testing";
import { DEFAULT_MODEL_CONFIG } from "@print/shared";
const __actual = [
  { ...(await import("@print/db")) } as typeof import("@print/db"),
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/pdf/quotation-pdf")) } as typeof import("@/lib/pdf/quotation-pdf"),
  { ...(await import("@/lib/telegram")) } as typeof import("@/lib/telegram"),
  { ...(await import("@/lib/storage")) } as typeof import("@/lib/storage"),
  { ...(await import("node:fs/promises")) } as typeof import("node:fs/promises"),
] as const;

/**
 * The checkout single-use fence against a real database: two concurrent
 * checkouts that both read the model as unsubmitted must still produce exactly
 * one quotation, because the claim re-asserts "not submitted, on no quotation"
 * inside the write transaction.
 */

const SESSION = "6a86537f-bbc4-45d8-b9b6-8f4c6efe62ec";
const MODEL_ID = "11111111-1111-4111-8111-111111111111";
const SLICE_ID = "22222222-2222-4222-8222-222222222222";

const mocks = vi.hoisted(() => ({
  findSessionModel: vi.fn(),
  findSliceByKey: vi.fn(),
}));

vi.mock("@print/db", async () => {
  const actual = __actual[0];
  return { ...actual, findSessionModel: mocks.findSessionModel, findSliceByKey: mocks.findSliceByKey };
});
vi.mock("@/lib/api-util", async () => ({
  ...(__actual[1]),
  guardMutation: vi.fn(async () => null),
}));
vi.mock("@/lib/session", async () => ({ ...__actual[2], ...(await (() => ({ getQuoteSessionId: vi.fn(async () => SESSION) }))()) }));
vi.mock("@/lib/pdf/quotation-pdf", async () => ({ ...__actual[3], ...(await (() => ({ renderQuotationPdf: vi.fn(async () => Buffer.from("%PDF-1.4\n%%EOF\n")) }))()) }));
vi.mock("@/lib/telegram", async () => ({ ...__actual[4], ...(await (() => ({ notifyNewQuotation: vi.fn(async () => {}), sendOperatorAlert: vi.fn(async () => {}) }))()) }));
vi.mock("@/lib/storage", async () => ({ ...__actual[5], ...(await (() => ({
  ensureStorageDirs: vi.fn(async () => {}),
  hasPdfStorageHeadroom: vi.fn(async () => true),
  pdfPath: vi.fn((number: string) => `/nonexistent/${number}.pdf`),
  removeQuietly: vi.fn(async () => {}),
}))()) }));
vi.mock("node:fs/promises", async () => ({
  ...(__actual[6]),
  writeFile: vi.fn(async () => {}),
}));

const { POST } = await import("@/app/api/quotations/route");

function checkoutRequest() {
  return new Request("http://localhost/api/quotations", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "198.51.100.42" },
    body: JSON.stringify({
      customer: { name: "Checkout Fence", email: "fence@example.com", phone: "+919876543210", city: "Guwahati", notes: "" },
      items: [{ modelId: MODEL_ID, config: DEFAULT_MODEL_CONFIG }],
    }),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  useTestDatabase();
  // A shop on sale: every material has the owner's live preset.
  await insertLiveFilaments(FILAMENT_SLOTS);
  const actual = __actual[0];
  mocks.findSessionModel.mockImplementation(actual.findSessionModel);
  mocks.findSliceByKey.mockImplementation(() => findSlice(SLICE_ID));
  await insertModel({ id: MODEL_ID, sessionId: SESSION, originalName: "fence.stl", format: "stl", bboxXMm: 20, bboxYMm: 20, bboxZMm: 20, volumeCm3: 8 });
  await insertSlice({ id: SLICE_ID, status: "DONE", filamentGrams: 12.5, filamentMm: 4200, printSeconds: 3600, supportGrams: 0 });
});

describe("checkout single-use database fence", () => {
  it("allows exactly one of two concurrent requests to claim a model", async () => {
    // Hold both requests after their (unsubmitted) model read until both have read.
    const actual = __actual[0];
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    mocks.findSessionModel.mockImplementation(async (id: string, session: string) => {
      const model = await actual.findSessionModel(id, session);
      expect(model?.submittedAt).toBeNull();
      if (++reads === 2) release();
      await bothRead;
      return model;
    });

    const responses = await Promise.all([POST(checkoutRequest() as never), POST(checkoutRequest() as never)]);

    expect(reads).toBe(2);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    await expect(responses.find((r) => r.status === 409)!.json()).resolves.toMatchObject({
      error: { code: "MODEL_ALREADY_SUBMITTED" },
    });
    const count = async (table: "Quotation" | "QuotationItem" | "StatusHistory") =>
      Number(get<{ n: number }>(sql`SELECT count(*) AS "n" FROM ${sql.id(table)}`)?.n);
    expect(await count("Quotation")).toBe(1);
    expect(await count("QuotationItem")).toBe(1);
    expect(await count("StatusHistory")).toBe(1);
    expect((await actual.findModel(MODEL_ID))?.submittedAt).toBeInstanceOf(Date);
  });
});
