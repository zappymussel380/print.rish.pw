import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { FILAMENT_SLOTS } from "@print/shared";
import { findSlice, json, putSetting, run, sql, type SliceResult } from "@print/db";
import { insertModel, insertSlice, useTestDatabase, insertLiveFilaments } from "@print/db/testing";
const __actual = [
  { ...(await import("@print/db")) } as typeof import("@print/db"),
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/queue")) } as typeof import("@/lib/queue"),
] as const;

const mocks = vi.hoisted(() => ({
  findSlice: vi.fn(),
  findSliceByKey: vi.fn(),
  guardMutation: vi.fn(),
  getQuoteSessionId: vi.fn(),
  queueAdd: vi.fn(),
  queueRemove: vi.fn(),
  queueGetJob: vi.fn(),
  rateLimit: vi.fn(),
}));

// Real database. The two slice lookups are spied on (passing through by
// default) so a test can interleave a concurrent worker write between the
// route's read and its write, and see what the route asked for.
vi.mock("@print/db", async () => {
  const actual = __actual[0];
  return { ...actual, findSlice: mocks.findSlice, findSliceByKey: mocks.findSliceByKey };
});

vi.mock("@/lib/api-util", async () => ({ ...__actual[1], ...(await (() => ({
  guardMutation: mocks.guardMutation,
  readJsonBody: async (request: Request) => {
    try {
      return { ok: true, value: await request.json() };
    } catch {
      return {
        ok: false,
        response: Response.json(
          { error: { code: "BAD_JSON", message: "Request body must be JSON" } },
          { status: 400 },
        ),
      };
    }
  },
  jsonError: (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status }),
}))()) }));

vi.mock("@/lib/security", async () => ({ ...__actual[2], ...(await (() => ({
  RATE_LIMITS: {
    slice: { max: 1, windowSeconds: 1 },
    slicePoll: { max: 3000, windowSeconds: 600 },
  },
  clientIp: () => "127.0.0.1",
  rateLimit: mocks.rateLimit,
}))()) }));

vi.mock("@/lib/session", async () => ({ ...__actual[3], ...(await (() => ({
  getQuoteSessionId: mocks.getQuoteSessionId,
}))()) }));

vi.mock("@/lib/queue", async () => ({ ...__actual[4], ...(await (() => ({
  getSliceQueue: () => ({
    add: mocks.queueAdd,
    remove: mocks.queueRemove,
    getJob: mocks.queueGetJob,
  }),
}))()) }));

const { GET } = await import("@/app/api/slices/[id]/route");
const { POST } = await import("@/app/api/slices/route");

const SESSION = "22222222-2222-4222-8222-222222222222";
const MODEL_ID = "33333333-3333-4333-8333-333333333333";
const SLICE_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "55555555-5555-4555-8555-555555555555";
const HASH = "a".repeat(64);

const sliceRow = async () => (await findSlice(SLICE_ID))!;
const setSlice = (values: Partial<Omit<SliceResult, "settingsJson" | "rawMeta">>) =>
  run(sql`UPDATE "SliceResult" SET ${sql.set(values)} WHERE "id" = ${SLICE_ID}`);

/** The model on screen, and the cached slice the route's key lookup finds. */
async function seed(slice: Partial<Omit<SliceResult, "settingsJson" | "rawMeta">>) {
  await insertModel({ id: MODEL_ID, sessionId: SESSION, fileHash: HASH, format: "stl", storedPath: `/data/uploads/${MODEL_ID}.stl` });
  await insertSlice({ id: SLICE_ID, attemptId: ATTEMPT_ID, fileHash: HASH, slicerVersion: "2.4.1", ...slice });
  // Whatever key the route derives from the printer profile, it finds this row.
  mocks.findSliceByKey.mockImplementation(async () => (__actual[0]).findSlice(SLICE_ID));
}

const plaRequest = () =>
  new Request("http://localhost/api/slices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      modelId: MODEL_ID,
      settings: { material: "PLA", layerHeightUm: 200, infillPct: 15, supports: "auto" },
    }),
  });

beforeEach(async () => {
  vi.clearAllMocks();
  useTestDatabase();
  // A shop on sale: every material has the owner's live preset.
  await insertLiveFilaments(FILAMENT_SLOTS);
  const actual = __actual[0];
  mocks.findSlice.mockImplementation(actual.findSlice);
  mocks.findSliceByKey.mockImplementation(actual.findSliceByKey);
  mocks.queueGetJob.mockResolvedValue(null);
  mocks.guardMutation.mockResolvedValue(null);
  mocks.getQuoteSessionId.mockResolvedValue(SESSION);
  mocks.queueAdd.mockResolvedValue(undefined);
  mocks.queueRemove.mockResolvedValue(undefined);
  mocks.rateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
});

describe("GET /api/slices/:id", () => {
  it("rejects malformed ids before the database sees them", async () => {
    const res = await GET({} as never, { params: Promise.resolve({ id: "not-a-uuid" }) });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "NOT_FOUND", message: "Unknown slice" },
    });
    expect(mocks.findSlice).not.toHaveBeenCalled();
  });

  it("returns a clean 404 for unknown UUIDs", async () => {

    const res = await GET({} as never, {
      params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "NOT_FOUND", message: "Unknown slice" },
    });
  });
});

describe("POST /api/slices", () => {
  const failed = {
    status: "FAILED",
    progressPct: 97,
    progressStage: "failed",
    progressMessage: "Slicing failed",
    errorCode: "NO_OUTPUT",
    errorMessage: "Slicer did not produce output",
    completedAt: new Date(),
  } as const;

  it("returns reset progress when explicitly retrying a failed slice", async () => {
    await seed(failed);

    const res = await POST(plaRequest() as never);

    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      sliceId: SLICE_ID,
      status: "queued",
      progress: { percent: 0, stage: "queued", message: "Waiting for a slicer" },
      error: null,
    });
    const row = await sliceRow();
    expect(row).toMatchObject({ status: "QUEUED", progressPct: 0, errorCode: null, completedAt: null });
    expect(row.attemptId).not.toBe(ATTEMPT_ID);
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      "slice",
      expect.objectContaining({ attemptId: row.attemptId }),
      expect.any(Object),
    );
    expect(mocks.queueGetJob).not.toHaveBeenCalled();
    expect(mocks.queueRemove).not.toHaveBeenCalled();
  });

  it("does not overwrite a concurrent winner when retrying a failed slice", async () => {
    await seed(failed);
    // The route reads FAILED; a worker finishes another request's retry before
    // the route's conditional update runs.
    mocks.findSliceByKey.mockImplementationOnce(async () => {
      const stale = await sliceRow();
      await setSlice({
        attemptId: "66666666-6666-4666-8666-666666666666",
        status: "DONE",
        progressPct: 100,
        progressStage: "complete",
        progressMessage: "Slicing complete",
        filamentGrams: 12.5,
        filamentMm: 4200,
        printSeconds: 3600,
        errorCode: null,
        errorMessage: null,
      });
      return stale;
    });

    const res = await POST(plaRequest() as never);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sliceId: SLICE_ID, status: "done" });
    expect(await sliceRow()).toMatchObject({ status: "DONE", attemptId: "66666666-6666-4666-8666-666666666666" });
    expect(mocks.queueRemove).not.toHaveBeenCalled();
    expect(mocks.queueAdd).not.toHaveBeenCalled();
  });

  it("does not requeue when a worker completes after the initial status read", async () => {
    await seed({ status: "RUNNING", progressPct: 90, progressStage: "slicing", progressMessage: "Slicing" });
    // The route reads RUNNING; the worker writes DONE, then marks its job completed.
    mocks.findSliceByKey.mockImplementationOnce(async () => {
      const stale = await sliceRow();
      await setSlice({ status: "DONE", completedAt: new Date() });
      return stale;
    });
    mocks.queueGetJob.mockResolvedValueOnce({ state: "completed" });

    const res = await POST(plaRequest() as never);

    expect(res.status).toBe(200);
    expect(mocks.queueRemove).not.toHaveBeenCalled();
    expect(mocks.queueAdd).not.toHaveBeenCalled();
  });
});

describe("POST /api/slices — layer heights the shop offers", () => {
  const modelId = MODEL_ID;
  const post = (layerHeightUm: number) =>
    POST(
      new Request("http://localhost/api/slices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId, settings: { material: "PLA", layerHeightUm, infillPct: 15, supports: "auto" } }),
      }) as never,
    );
  const model = (locked: boolean) =>
    insertModel({
      id: modelId,
      sessionId: SESSION,
      fileHash: HASH,
      storedPath: `/data/uploads/${modelId}.3mf`,
      format: "3mf",
      ...(locked ? { defaultConfig: json({ layerHeightUm: 120 }), lockedConfig: json({ layerHeightUm: true }) } : {}),
    });

  beforeEach(async () => {
    await putSetting("catalogAvailability", { materials: { PLA: true }, layerHeights: [160] });
  });

  it("refuses one it doesn't, before the worker sees it", async () => {
    await model(false);
    const res = await post(200);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "LAYER_HEIGHT_UNAVAILABLE", message: "0.20 mm layers are not offered — pick 0.16 mm." } });
    expect(mocks.queueAdd).not.toHaveBeenCalled();
  });

  it("lets a 3MF that locked a height the shop no longer offers slice at the customer's", async () => {
    await model(true);
    const res = await post(160);
    expect(res.status).toBe(202);
    expect(mocks.queueAdd).toHaveBeenCalledWith("slice", expect.objectContaining({ settings: expect.objectContaining({ layerHeightUm: 160 }) }), expect.any(Object));
  });

  it("still honours the lock when its height is offered", async () => {
    await putSetting("catalogAvailability", { materials: { PLA: true }, layerHeights: [120, 160] });
    await model(true);
    const res = await post(160);
    expect(res.status).toBe(202);
    expect(mocks.queueAdd).toHaveBeenCalledWith("slice", expect.objectContaining({ settings: expect.objectContaining({ layerHeightUm: 120 }) }), expect.any(Object));
  });
});
