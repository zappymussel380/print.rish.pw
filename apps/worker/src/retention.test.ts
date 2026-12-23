import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { closeDatabase, findModel, findQuotation, putSetting, useDatabase } from "@print/db";
import { insertModel, insertQuotation, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("./config.js")) } as typeof import("./config.js"),
] as const;

const LIVE_ID = "11111111-1111-4111-8111-111111111111";
const DEAD_ID = "22222222-2222-4222-8222-222222222222";
const STALE_ID = "33333333-3333-4333-8333-333333333333";

const mocks = vi.hoisted(() => ({
  state: { dir: "", pdfDir: "" },
}));


vi.mock("./config.js", async () => ({ ...__actual[0], ...(await (() => ({
  config: {
    get uploadDir() {
      return mocks.state.dir;
    },
    get pdfDir() {
      return mocks.state.pdfDir;
    },
    uploadRetentionHours: 24,
    fileRetentionDays: 30,
    quotationRetentionDays: 90,
  },
}))()) }));

const { loadRetentionPolicy, runRetention } = await import("./retention");

const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never;
const POLICY = { uploadRetentionHours: 24, fileRetentionDays: 30, quotationRetentionDays: 90 };

async function putOld(path: string): Promise<string> {
  await writeFile(path, "x");
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(path, old, old);
  return path;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.state.dir = await mkdtemp(join(tmpdir(), "print-retention-"));
  mocks.state.pdfDir = join(mocks.state.dir, "pdfs");
  await mkdir(join(mocks.state.dir, "thumbs"));
  await mkdir(mocks.state.pdfDir);
  useTestDatabase();
});

afterEach(async () => {
  if (mocks.state.dir) await rm(mocks.state.dir, { recursive: true, force: true });
});

describe("retention and STEP sources", () => {
  it("deletes the retained STEP source with a stale upload", async () => {
    const stored = join(mocks.state.dir, `${STALE_ID}.stl`);
    const source = join(mocks.state.dir, `${STALE_ID}.step`);
    await putOld(stored);
    await putOld(source);
    await insertModel({
      id: STALE_ID,
      format: "stl",
      sourceFormat: "step",
      storedPath: stored,
      createdAt: new Date(Date.now() - 2 * 86_400_000),
    });

    await runRetention(log, POLICY);

    expect(existsSync(stored)).toBe(false);
    expect(existsSync(source)).toBe(false);
    expect(await findModel(STALE_ID)).toBeNull();
  });

  it("never follows a model id out of the upload folder", async () => {
    // A restored database is checked for its shape, not for what its ids say.
    const outside = await mkdtemp(join(tmpdir(), "print-outside-"));
    try {
      const names = ["victim.stl", "victim.step", "victim.png"];
      for (const name of names) await putOld(join(outside, name));
      // Climbs far enough from both uploads/ and uploads/thumbs/.
      const id = `${"../".repeat(12)}${outside.slice(1)}/victim`;
      await insertModel({ id, format: "stl", sourceFormat: "step", createdAt: new Date(Date.now() - 2 * 86_400_000) });

      await runRetention(log, POLICY);

      expect(await findModel(id)).toBeNull();
      for (const name of names) expect(existsSync(join(outside, name))).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("keeps live STEP sources and reaps orphaned ones", async () => {
    const liveStored = join(mocks.state.dir, `${LIVE_ID}.stl`);
    const liveSource = join(mocks.state.dir, `${LIVE_ID}.step`);
    const deadSource = join(mocks.state.dir, `${DEAD_ID}.step`);
    await putOld(liveStored);
    await putOld(liveSource);
    await putOld(deadSource);
    // Uploaded just now: neither stale nor orphaned.
    await insertModel({ id: LIVE_ID, format: "stl", sourceFormat: "step", storedPath: liveStored });

    await runRetention(log, POLICY);

    expect(existsSync(liveStored)).toBe(true);
    expect(existsSync(liveSource)).toBe(true);
    expect(existsSync(deadSource)).toBe(false);
  });

  it("leaves the public showcase alone", async () => {
    // The showcase lives under uploadDir/showcase and has no model row, so an
    // orphan sweep that walked it — or that ever started matching directories
    // recursively — would silently delete the published gallery. Nothing else
    // catches that; the photos would simply stop loading one morning.
    const showcase = join(mocks.state.dir, "showcase");
    await mkdir(showcase);
    const photo = await putOld(join(showcase, `${DEAD_ID}.png`));
    const jpeg = await putOld(join(showcase, `${LIVE_ID}.jpg`));

    await runRetention(log, POLICY);

    expect(existsSync(photo)).toBe(true);
    expect(existsSync(jpeg)).toBe(true);
  });

  it("keeps old temp uploads a queued ingest job still owns", async () => {
    // After a worker outage longer than the orphan grace, the backlog's temp
    // files are old by the time the startup sweep runs — but still wanted.
    const tmp = join(mocks.state.dir, "tmp");
    await mkdir(tmp);
    const queued = await putOld(join(tmp, LIVE_ID));
    const leftover = await putOld(join(tmp, DEAD_ID));

    await runRetention(log, POLICY, { liveTmpNames: async () => new Set([LIVE_ID]) });

    expect(existsSync(queued)).toBe(true);
    expect(existsSync(leftover)).toBe(false);
  });

  it("leaves temp uploads alone when the upload queue can't be read", async () => {
    const tmp = join(mocks.state.dir, "tmp");
    await mkdir(tmp);
    const upload = await putOld(join(tmp, LIVE_ID));

    await runRetention(log, POLICY, {
      liveTmpNames: async () => {
        throw new Error("database busy");
      },
    });

    expect(existsSync(upload)).toBe(true);
  });
});

describe("the owner's retention settings", () => {
  it("use the environment until saved, then the saved days", async () => {
    expect(await loadRetentionPolicy(log)).toEqual({ uploadRetentionHours: 24, fileRetentionDays: 30, quotationRetentionDays: 90 });
    await putSetting("retention", { uploadRetentionDays: 3, fileRetentionDays: 60, quotationRetentionDays: null });
    expect(await loadRetentionPolicy(log)).toEqual({ uploadRetentionHours: 72, fileRetentionDays: 60, quotationRetentionDays: null });
  });

  it("skip the sweep when the settings can't be read, rather than delete on a guess", async () => {
    // A database without the schema: the settings read fails.
    closeDatabase();
    useDatabase(":memory:");
    expect(await loadRetentionPolicy(log)).toBeNull();
  });

  const finishedLongAgo = () =>
    insertQuotation({ id: "q1", number: "RSP-2026-0001", status: "COMPLETED", updatedAt: new Date(Date.now() - 200 * 86_400_000) });

  it("never delete quotations when kept for good, or on a purge", async () => {
    await finishedLongAgo();
    await runRetention(log, { ...POLICY, quotationRetentionDays: null });
    expect(await findQuotation("q1")).not.toBeNull();

    const report = await runRetention(log, POLICY, { purgeOnly: true });
    expect(await findQuotation("q1")).not.toBeNull();
    expect(report.deletedQuotations).toBe(0);
  });

  it("still delete finished quotations past the saved days", async () => {
    await finishedLongAgo();
    // Recent, or not finished: kept.
    await insertQuotation({ status: "DELIVERED" });
    await insertQuotation({ status: "PRINTING", updatedAt: new Date(Date.now() - 200 * 86_400_000) });
    const report = await runRetention(log, POLICY);
    expect(await findQuotation("q1")).toBeNull();
    expect(report.deletedQuotations).toBe(1);
  });
});
