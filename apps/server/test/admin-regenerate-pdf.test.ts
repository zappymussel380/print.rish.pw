import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { findQuotation, rawDatabase } from "@print/db";
import { insertItem, insertModel, insertQuotation, insertSlice, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("node:fs/promises")) } as typeof import("node:fs/promises"),
  { ...(await import("@/lib/storage")) } as typeof import("@/lib/storage"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/env")) } as typeof import("@/lib/env"),
  { ...(await import("@/lib/pdf/quotation-pdf")) } as typeof import("@/lib/pdf/quotation-pdf"),
  { ...(await import("@/lib/thumbs")) } as typeof import("@/lib/thumbs"),
] as const;


const fs = vi.hoisted(() => ({ writeFile: vi.fn() }));

const storage = vi.hoisted(() => ({
  ensureStorageDirs: vi.fn(async () => {}),
  hasPdfStorageHeadroom: vi.fn(async () => true),
  pdfPath: vi.fn((number: string) => `/data/pdfs/${number}.pdf`),
  removeQuietly: vi.fn(async () => {}),
}));

const security = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(() => true),
  withLock: vi.fn(
    async (_name: string, action: () => Promise<unknown>): Promise<unknown> => {
      await action();
      return true;
    },
  ),
}));

const requireAdminApi = vi.hoisted(() => vi.fn(async (): Promise<Response | null> => null));

const renderQuotationPdf = vi.hoisted(() =>
  vi.fn(async (_data: unknown) => Buffer.from("%PDF-regenerated")),
);
const readThumbPng = vi.hoisted(() => vi.fn(async () => null));

vi.mock("node:fs/promises", async () => ({ ...__actual[0], ...(await (() => ({ writeFile: fs.writeFile }))()) }));
vi.mock("@/lib/storage", async () => ({ ...__actual[1], ...(await (() => storage)()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[2], ...(await (() => security)()) }));
vi.mock("@/lib/api-util", async () => ({ ...__actual[3], ...(await (() => ({
  requireAdminApi,
  jsonError: (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status }),
}))()) }));
vi.mock("@/lib/env", async () => ({ ...__actual[4], ...(await (() => ({ env: { storageReserveBytes: 1024 } }))()) }));
vi.mock("@/lib/pdf/quotation-pdf", async () => ({ ...__actual[5], ...(await (() => ({ renderQuotationPdf }))()) }));
vi.mock("@/lib/thumbs", async () => ({ ...__actual[6], ...(await (() => ({ readThumbPng }))()) }));

const { POST } = await import("@/app/api/admin/quotations/[id]/regenerate-pdf/route");


const UPDATED_AT = new Date("2026-07-16T10:00:00Z");
const MODEL_ID = "11111111-1111-4111-8111-111111111111";
const HASH = "c".repeat(64);

/** The frozen quotation the PDF is rebuilt from. */
async function seed(pdfPath: string | null = "/data/pdfs/RSP-2026-0002.pdf") {
  const quotation = await insertQuotation({
    id: "quote-id",
    number: "RSP-2026-0002",
    createdAt: new Date("2026-07-15T10:00:00Z"),
    updatedAt: UPDATED_AT,
    customerName: "Madhusudhan V",
    customerEmail: "madhu@example.com",
    customerPhone: "9894526672",
    customerCity: "Chennai",
    notes: "Handle with care",
    setupFeePaise: 5000,
    shippingPaise: 0,
    totalPaise: 86229,
    roundOffPaise: 0,
    estimatedCompletion: new Date("2026-07-20T10:00:00Z"),
    pdfPath,
  });
  const model = await insertModel({
    id: MODEL_ID,
    originalName: "Spacer_Plate.STL",
    format: "stl",
    sizeBytes: 2_482_684,
    fileHash: HASH,
    thumbPath: `/data/uploads/thumbs/${MODEL_ID}.png`,
    bboxXMm: 62.4,
    bboxYMm: 40,
    bboxZMm: 18.2,
    volumeCm3: 31.7,
  });
  const slice = await insertSlice({
    status: "DONE",
    filamentGrams: 19.3,
    filamentMm: 6470,
    printSeconds: 3060,
    slicerVersion: "OrcaSlicer 2.3.0",
    supportGrams: 1.25,
  });
  await insertItem({
    quotationId: quotation.id,
    modelId: model.id,
    sliceResultId: slice.id,
    material: "PETG",
    colour: "black",
    layerHeightUm: 200,
    infillPct: 15,
    supports: "AUTO",
    quantity: 2,
    unitGrams: 19.3,
    unitPrintSeconds: 3060,
    materialPaise: 5790,
    electricityPaise: 1836,
    maintenancePaise: 2027,
    subtotalPaise: 9653,
  });
}

const row = async () => (await findQuotation("quote-id"))!;

function request(): Request {
  return new Request("https://print.rish.pw/api/admin/quotations/quote-id/regenerate-pdf", {
    method: "POST",
  }) as Request;
}

const ctx = { params: Promise.resolve({ id: "quote-id" }) };

describe("admin PDF regeneration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTestDatabase();
    requireAdminApi.mockResolvedValue(null);
    security.assertSameOrigin.mockReturnValue(true);
    storage.hasPdfStorageHeadroom.mockResolvedValue(true);
    renderQuotationPdf.mockResolvedValue(Buffer.from("%PDF-regenerated"));
  });

  it("rebuilds the PDF from frozen items and persists it under the write lock", async () => {
    await seed();
    const response = await POST(request(), ctx);

    expect(response.status).toBe(200);
    expect(renderQuotationPdf).toHaveBeenCalledTimes(1);
    const data = renderQuotationPdf.mock.calls[0]![0] as Record<string, unknown>;
    expect(data).toMatchObject({
      number: "RSP-2026-0002",
      setupFeePaise: 5000,
      shippingPaise: 0,
      roundOffPaise: 0,
      totalPaise: 86229,
      customer: {
        name: "Madhusudhan V",
        email: "madhu@example.com",
        phone: "9894526672",
        city: "Chennai",
        notes: "Handle with care",
      },
    });
    expect(data.lines).toEqual([
      {
        fileName: "Spacer_Plate.STL",
        material: "PETG",
        colour: "black",
        // Real rows carry the optional names as null (no name was chosen).
        colourName: null,
        materialName: null,
        layerHeightUm: 200,
        infillPct: 15,
        supports: "auto",
        // What the slicer measured, read back from the frozen slice.
        supportGrams: 1.25,
        quantity: 2,
        totalGrams: 38.6,
        totalPrintSeconds: 6120,
        subtotalPaise: 9653,
      },
    ]);
    expect(data.totalGrams).toBeCloseTo(38.6);
    expect(data.totalPrintSeconds).toBe(6120);
    const annexures = data.annexures as Array<Record<string, unknown>>;
    expect(annexures).toHaveLength(1);
    expect(annexures[0]).toMatchObject({
      fileName: "Spacer_Plate.STL",
      geometry: { bboxXMm: 62.4, volumeCm3: 31.7, format: "stl", sizeBytes: 2_482_684 },
      slicer: { filamentGrams: 19.3, printSeconds: 3060, slicerVersion: "OrcaSlicer 2.3.0" },
      settings: { supports: "auto", quantity: 2 },
    });
    expect(readThumbPng).toHaveBeenCalledWith(MODEL_ID, HASH, `/data/uploads/thumbs/${MODEL_ID}.png`);

    expect(security.withLock).toHaveBeenCalledWith(
      "pdf-write",
      expect.any(Function),
      expect.anything(),
    );
    expect(storage.removeQuietly).toHaveBeenCalledWith("/data/pdfs/RSP-2026-0002.pdf");
    expect(fs.writeFile).toHaveBeenCalledWith(
      "/data/pdfs/RSP-2026-0002.pdf",
      expect.any(Buffer),
      { flag: "wx", mode: 0o600 },
    );
    // The path is already recorded: re-rendering must not touch the row, or
    // the updatedAt bump restarts a finished quotation's retention clock.
    expect((await row()).updatedAt).toEqual(UPDATED_AT);
  });

  it("records the path of a quotation whose first render failed", async () => {
    await seed(null);

    const response = await POST(request(), ctx);

    expect(response.status).toBe(200);
    expect((await row()).pdfPath).toBe("/data/pdfs/RSP-2026-0002.pdf");
  });

  it("rolls the file back when the pdfPath update fails", async () => {
    await seed(null);
    rawDatabase().exec(`CREATE TRIGGER "fail_pdf" BEFORE UPDATE OF "pdfPath" ON "Quotation"
      BEGIN SELECT RAISE(ABORT, 'db down'); END`);

    const response = await POST(request(), ctx);

    expect(response.status).toBe(500);
    const writeOrder = fs.writeFile.mock.invocationCallOrder[0]!;
    const rollbackCall = storage.removeQuietly.mock.invocationCallOrder.at(-1)!;
    expect(rollbackCall).toBeGreaterThan(writeOrder);
    expect(storage.removeQuietly).toHaveBeenLastCalledWith("/data/pdfs/RSP-2026-0002.pdf");
  });

  it("returns 404 for an unknown quotation", async () => {
    const response = await POST(request(), ctx);

    expect(response.status).toBe(404);
    expect(renderQuotationPdf).not.toHaveBeenCalled();
  });

  it("short-circuits when the admin gate rejects", async () => {
    requireAdminApi.mockResolvedValue(
      Response.json({ error: { code: "UNAUTHORISED" } }, { status: 401 }),
    );

    const response = await POST(request(), ctx);

    expect(response.status).toBe(401);
    expect(renderQuotationPdf).not.toHaveBeenCalled();
  });

  it("rejects cross-origin requests", async () => {
    security.assertSameOrigin.mockReturnValue(false);

    const response = await POST(request(), ctx);

    expect(response.status).toBe(403);
    expect(renderQuotationPdf).not.toHaveBeenCalled();
  });

  it("returns 503 when the pdf write lock is busy", async () => {
    await seed(null);
    security.withLock.mockResolvedValueOnce(null);

    const response = await POST(request(), ctx);

    expect(response.status).toBe(503);
    expect((await row()).pdfPath).toBeNull();
  });
});
