import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { all, newId, rawDatabase, sql } from "@print/db";
import { insertModel, insertQuotation, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@print/db")) } as typeof import("@print/db"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/storage")) } as typeof import("@/lib/storage"),
] as const;

/**
 * Regression coverage for the session-cleanup DELETE contract
 * (app/api/models/route.ts).
 *
 * The bug this guards against: cleanup used to delete EVERY unattached model in
 * the session, so an on-screen model uploaded alongside older stranded ones got
 * wiped too — leaving the UI showing a model whose row/file is gone, which then
 * broke slicing/checkout. The fix has the client send `keep` (its on-screen
 * server ids) and the route excludes them. These tests fail if that exclusion is
 * ever dropped.
 *
 * Runs against a real in-memory SQLite database, so the assertions exercise
 * real deletion behaviour rather than call shapes.
 */

interface Row {
  id: string;
  sessionId: string;
  storedPath: string;
  thumbPath: string | null;
  attached: boolean; // true = referenced by a submitted quotation (has items)
  originalName?: string;
  format?: string;
  sizeBytes?: number;
  bboxXMm?: number | null;
  bboxYMm?: number | null;
  bboxZMm?: number | null;
  volumeCm3?: number | null;
}

const SESSION = "sess-1";

const mocks = vi.hoisted(() => {
  // Called each time a query applies the "on no quotation" filter.
  const onNotQuoted = { hook: null as null | ((call: number) => void), calls: 0 };
  const removeQuietly = vi.fn(async (_path: string) => {});
  const modelPath = vi.fn((id: string, format?: string) => `/u/${id}.${format ?? "stl"}`);
  const thumbPath = vi.fn((id: string) => `/t/${id}.png`);

  return { onNotQuoted, removeQuietly, modelPath, thumbPath };
});

vi.mock("@print/db", async () => {
  const actual = __actual[0];
  return {
    ...actual,
    // Count the route's per-model deletes; a hook can act just before one runs.
    run: ((query: Parameters<typeof actual.run>[0]) => {
      if (query.text.startsWith(`DELETE FROM "UploadedModel"`)) {
        mocks.onNotQuoted.calls += 1;
        mocks.onNotQuoted.hook?.(mocks.onNotQuoted.calls);
      }
      return actual.run(query);
    }) as typeof actual.run,
  };
});
vi.mock("@/lib/session", async () => ({ ...__actual[1], ...(await (() => ({ getQuoteSessionId: vi.fn(async () => SESSION) }))()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[2], ...(await (() => ({
  assertSameOrigin: vi.fn(() => true),
  clientIp: vi.fn(() => "127.0.0.1"),
  rateLimit: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
  RATE_LIMITS: { modelMutation: { max: 60, windowSeconds: 600 } },
}))()) }));
vi.mock("@/lib/storage", async () => ({ ...__actual[3], ...(await (() => ({
  removeQuietly: mocks.removeQuietly,
  modelPath: mocks.modelPath,
  thumbPath: mocks.thumbPath,
}))()) }));

// Imported after the mocks are registered.
const { DELETE, GET } = await import("@/app/api/models/route");

/** Real streaming request body so bounded JSON parsing is covered too.
 * `throws` reproduces an absent body. */
const req = (body: unknown, throws = false): Request =>
  new Request("http://localhost/api/models", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    ...(throws ? {} : { body: JSON.stringify(body) }),
  }) as unknown as Request;

const getReq = (url: string): Request =>
  ({
    url: url,
  }) as unknown as Request;

let quotationId = "";
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.onNotQuoted.hook = null;
  mocks.onNotQuoted.calls = 0;
  useTestDatabase();
  quotationId = (await insertQuotation()).id;
});

/** Attach a model to the submitted quotation, synchronously (usable from inside
 *  a query builder callback, i.e. between two statements of the route). */
function attachNow(modelId: string) {
  const slice = newId();
  rawDatabase().exec(`INSERT INTO "SliceResult" ("id", "attemptId", "fileHash", "settingsKey", "settingsJson", "slicerVersion")
    VALUES ('${slice}', '${newId()}', '${"e".repeat(64)}', '${slice}', '{}', 'test')`);
  rawDatabase().exec(`INSERT INTO "QuotationItem" ("id", "quotationId", "modelId", "sliceResultId", "material", "colour",
      "layerHeightUm", "infillPct", "supports", "quantity", "unitGrams", "unitPrintSeconds", "materialPaise",
      "electricityPaise", "maintenancePaise", "subtotalPaise")
    VALUES ('${newId()}', '${quotationId}', '${modelId}', '${slice}', 'PLA', '#000', 200, 15, 'AUTO', 1, 1, 1, 1, 1, 1, 3)`);
}

async function seed(rows: Row[]) {
  for (const { attached, ...row } of rows) {
    await insertModel(row);
    if (attached) attachNow(row.id);
  }
}
const ids = async () => all<{ id: string }>(sql`SELECT "id" FROM "UploadedModel" ORDER BY "id"`).map((r) => r.id);

describe("DELETE /api/models — session cleanup", () => {
  it("deletes stranded orphans but preserves on-screen, quoted, and other-session models", async () => {
    await seed([
      { id: "A", sessionId: "sess-1", storedPath: "/u/A.stl", thumbPath: "/t/A.png", attached: false }, // old orphan
      { id: "B", sessionId: "sess-1", storedPath: "/u/B.stl", thumbPath: "/t/B.png", attached: false }, // fresh, on screen
      { id: "C", sessionId: "sess-1", storedPath: "/u/C.stl", thumbPath: null, attached: true }, // quoted
      { id: "D", sessionId: "sess-2", storedPath: "/u/D.stl", thumbPath: null, attached: false }, // other session
    ]);

    // The client still has model B on screen, so it asks to keep it.
    const res = await DELETE(req({ keep: ["B"] }));

    expect(await res.json()).toEqual({ cleared: 1 });
    // Only the stranded orphan A is gone; B, C, D all survive.
    expect(await ids()).toEqual(["B", "C", "D"]);
    // Files unlinked for A only — never for the still-active model B.
    expect(mocks.removeQuietly).toHaveBeenCalledWith("/u/A.stl");
    expect(mocks.removeQuietly).toHaveBeenCalledWith("/t/A.png");
    expect(mocks.removeQuietly).not.toHaveBeenCalledWith("/u/B.stl");
    expect(mocks.removeQuietly).not.toHaveBeenCalledWith("/t/B.png");
  });

  it("clears every unattached model when no keep list is sent (post-reload cleanup)", async () => {
    await seed([
      { id: "A", sessionId: "sess-1", storedPath: "/u/A.stl", thumbPath: null, attached: false },
      { id: "B", sessionId: "sess-1", storedPath: "/u/B.stl", thumbPath: null, attached: false },
      { id: "C", sessionId: "sess-1", storedPath: "/u/C.stl", thumbPath: null, attached: true }, // quoted, keep
    ]);

    // Absent/invalid body → keep nothing.
    const res = await DELETE(req(null, true));

    expect(await res.json()).toEqual({ cleared: 2 });
    expect(await ids()).toEqual(["C"]);
  });

  it("preserves files when a model is attached in the findMany→delete race window", async () => {
    // Codex high finding: the row must be deleted BEFORE its files are unlinked,
    // re-asserting `items:{none:{}}` atomically, so a checkout that attaches the
    // model between the batch select and the per-row delete keeps its artefacts.
    await seed([
      { id: "A", sessionId: "sess-1", storedPath: "/u/A.stl", thumbPath: "/t/A.png", attached: false }, // wins the race
      { id: "B", sessionId: "sess-1", storedPath: "/u/B.stl", thumbPath: "/t/B.png", attached: false }, // genuine orphan
    ]);

    // Reproduce the race: the select returns the unattached snapshot [A, B], then
    // a concurrent checkout attaches A before the route's atomic delete of A.
    // (Delete 1 is A's, after the select ran.)
    mocks.onNotQuoted.hook = (call) => {
      if (call === 1) attachNow("A");
    };

    const res = await DELETE(req({ keep: [] }));

    // A survived the atomic delete (its deleteMany matched 0), only B was cleared.
    expect(await res.json()).toEqual({ cleared: 1 });
    expect(await ids()).toEqual(["A"]);
    // A's files must remain on disk — the whole point of delete-before-unlink.
    expect(mocks.removeQuietly).not.toHaveBeenCalledWith("/u/A.stl");
    expect(mocks.removeQuietly).not.toHaveBeenCalledWith("/t/A.png");
    // B, genuinely orphaned, is removed.
    expect(mocks.removeQuietly).toHaveBeenCalledWith("/u/B.stl");
    expect(mocks.removeQuietly).toHaveBeenCalledWith("/t/B.png");
  });
});

describe("GET /api/models — session model count", () => {
  it("counts only unattached models, so a submitted quote can't wedge the session", async () => {
    // Codex medium finding: the count (and the upload cap in uploads/route.ts,
    // which reuses this exact `items:{none:{}}` filter — "Mirrors GET/DELETE in
    // api/models") must exclude models already attached to a submitted quotation.
    // Otherwise a session that once submitted a cap's worth of models stays
    // permanently unable to start a new quote.
    await seed([
      { id: "A", sessionId: "sess-1", storedPath: "/u/A.stl", thumbPath: null, attached: false }, // counts
      { id: "B", sessionId: "sess-1", storedPath: "/u/B.stl", thumbPath: null, attached: false }, // counts
      { id: "C", sessionId: "sess-1", storedPath: "/u/C.stl", thumbPath: null, attached: true }, // submitted, excluded
      { id: "D", sessionId: "sess-1", storedPath: "/u/D.stl", thumbPath: null, attached: true }, // submitted, excluded
      { id: "E", sessionId: "sess-2", storedPath: "/u/E.stl", thumbPath: null, attached: false }, // other session
    ]);

    const res = await GET(getReq("http://localhost/api/models"));

    expect(await res.json()).toEqual({ count: 2 });
  });

  it("can return restorable metadata for only this session's unattached models", async () => {
    await seed([
      {
        id: "A",
        sessionId: "sess-1",
        storedPath: "/u/A.stl",
        thumbPath: null,
        attached: false,
        originalName: "bracket.stl",
        format: "stl",
        sizeBytes: 1234,
        bboxXMm: 10,
        bboxYMm: 20,
        bboxZMm: 30,
        volumeCm3: 4.25,
      },
      {
        id: "B",
        sessionId: "sess-1",
        storedPath: "/u/B.stl",
        thumbPath: null,
        attached: true,
        originalName: "quoted.stl",
        format: "stl",
        sizeBytes: 4321,
        bboxXMm: 20,
        bboxYMm: 20,
        bboxZMm: 20,
        volumeCm3: 8,
      },
      {
        id: "C",
        sessionId: "sess-2",
        storedPath: "/u/C.stl",
        thumbPath: null,
        attached: false,
        originalName: "other-session.stl",
        format: "stl",
        sizeBytes: 999,
        bboxXMm: 1,
        bboxYMm: 1,
        bboxZMm: 1,
        volumeCm3: 1,
      },
    ]);

    const res = await GET(getReq("http://localhost/api/models?include=models"));

    expect(await res.json()).toEqual({
      count: 1,
      models: [
        {
          id: "A",
          originalName: "bracket.stl",
          format: "stl",
          sizeBytes: 1234,
          bboxMm: { x: 10, y: 20, z: 30 },
          volumeCm3: 4.25,
          fitsBed: true,
        },
      ],
    });
  });
});
