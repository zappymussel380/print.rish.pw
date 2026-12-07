import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db, json, newId, transaction, useDatabase, closeDatabase, rawDatabase, isUniqueViolation } from "./db";
import { Queue, Worker, STALLED_REASON, sweepJobs } from "./jobs";
import * as kv from "./kv";
import { migrate } from "./migrate";
import { getSetting, putSetting } from "./settings";

const MIGRATIONS = join(fileURLToPath(new URL(".", import.meta.url)), "../migrations");

beforeEach(() => {
  useDatabase(":memory:");
  migrate(rawDatabase(), MIGRATIONS);
});
afterEach(() => closeDatabase());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean> | boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(10);
  }
}

describe("migrate", () => {
  it("is idempotent and records each migration", () => {
    const again = migrate(rawDatabase(), MIGRATIONS);
    expect(again.applied).toEqual([]);
    expect(again.skipped).toContain("0001_init");
  });
});

describe("value conventions", () => {
  it("round-trips JSON and Date columns", async () => {
    await putSetting("pricing", { a: 1, nested: ["x", null] });
    expect(await getSetting("pricing")).toEqual({ a: 1, nested: ["x", null] });
    expect(await getSetting("missing")).toBeNull();
    await putSetting("pricing", "just a string");
    expect(await getSetting("pricing")).toBe("just a string");

    const at = new Date("2026-12-07T10:20:30.456Z");
    const id = newId();
    await db()
      .insertInto("UploadedModel")
      .values({
        id,
        sessionId: newId(),
        originalName: "a.stl",
        storedPath: "/x",
        fileHash: "a".repeat(64),
        sizeBytes: 10,
        format: "stl",
        defaultConfig: json({ material: "PLA" }),
        submittedAt: at,
      })
      .execute();
    const row = await db().selectFrom("UploadedModel").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.submittedAt).toEqual(at);
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(Math.abs(row.createdAt.getTime() - Date.now())).toBeLessThan(5000);
    expect(row.defaultConfig).toEqual({ material: "PLA" });
    expect(row.lockedConfig).toBeNull();
  });

  it("enforces enum checks and unique keys", async () => {
    const base = {
      attemptId: newId(),
      fileHash: "b".repeat(64),
      settingsKey: "k",
      settingsJson: json({}),
      slicerVersion: "",
    };
    await db().insertInto("SliceResult").values({ id: newId(), ...base }).execute();
    const dup = await db().insertInto("SliceResult").values({ id: newId(), ...base }).execute().catch((e: unknown) => e);
    expect(isUniqueViolation(dup)).toBe(true);
    await expect(
      db().insertInto("SliceResult").values({ id: newId(), ...base, settingsKey: "k2", status: "BOGUS" as never }).execute(),
    ).rejects.toThrow();
  });
});

describe("transaction", () => {
  it("rolls back on error and lets nested helpers join", async () => {
    await expect(
      transaction(async () => {
        await putSetting("a", 1);
        await transaction(async () => putSetting("b", 2));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await getSetting("a")).toBeNull();
    expect(await getSetting("b")).toBeNull();
    await transaction(async () => putSetting("a", 3));
    expect(await getSetting("a")).toBe(3);
  });
});

describe("kv", () => {
  it("supports NX, expiry, incr, getdel and token release", async () => {
    expect(await kv.kvSet("lock", "t1", { ttlMs: 50, nx: true })).toBe(true);
    expect(await kv.kvSet("lock", "t2", { ttlMs: 50, nx: true })).toBe(false);
    expect(await kv.kvDelIfEquals("lock", "t2")).toBe(false);
    await sleep(60);
    expect(await kv.kvGet("lock")).toBeNull();
    expect(await kv.kvSet("lock", "t3", { ttlMs: 1000, nx: true })).toBe(true);
    expect(await kv.kvDelIfEquals("lock", "t3")).toBe(true);

    expect(await kv.kvIncrBy("n", 5, { ttlMs: 1000 })).toBe(5);
    expect(await kv.kvIncrBy("n", 2)).toBe(7);
    expect(await kv.kvGetDel("n")).toBe("7");
    expect(await kv.kvGet("n")).toBeNull();
  });

  it("keeps scored members ordered and prunes by score", async () => {
    await kv.zAdd("z", "b", 2);
    await kv.zAdd("z", "a", 1);
    await kv.zAdd("z", "c", 3, 1);
    await sleep(5);
    expect((await kv.zMembers("z")).map((m) => m.member)).toEqual(["a", "b"]);
    await kv.zRemUpTo("z", 1);
    expect(await kv.zCard("z")).toBe(1);
    expect(await kv.zHas("z", "b")).toBe(true);
    await kv.sweepExpired();
    expect(await kv.zHas("z", "c")).toBe(false);
  });
});

describe("jobs", () => {
  it("dedupes by job id, processes FIFO and stores the return value", async () => {
    const q = new Queue<{ n: number }, { doubled: number }>("t");
    await q.add("x", { n: 1 }, { jobId: "a" });
    await q.add("x", { n: 99 }, { jobId: "a" });
    await q.add("x", { n: 2 }, { jobId: "b" });
    expect(await q.countAhead("b")).toBe(1);
    const seen: number[] = [];
    const w = new Worker<{ n: number }, { doubled: number }>("t", async (job) => {
      seen.push(job.data.n);
      return { doubled: job.data.n * 2 };
    }, { pollMs: 10 });
    await until(async () => (await q.getJob("b"))?.state === "completed");
    await w.close();
    expect(seen).toEqual([1, 2]);
    expect((await q.getJob("a"))?.returnValue).toEqual({ doubled: 2 });
  });

  it("retries with backoff, then fails and reports attempts", async () => {
    const q = new Queue("r", { attempts: 2, backoffMs: 20 });
    await q.add("x", {}, { jobId: "j" });
    const failures: number[] = [];
    let calls = 0;
    const w = new Worker("r", async () => {
      calls += 1;
      throw new Error("nope");
    }, { pollMs: 5 });
    w.on("failed", (job) => failures.push(job.attemptsMade));
    await until(async () => (await q.getJob("j"))?.state === "failed");
    await w.close();
    expect(calls).toBe(2);
    expect(failures).toEqual([1, 2]);
    expect((await q.getJob("j"))?.failedReason).toBe("nope");
  });

  it("fails a stalled job when maxStalledCount is 0, and honours global concurrency", async () => {
    const q = new Queue("s");
    await q.add("x", {}, { jobId: "stuck" });
    await db().updateTable("jobs").set({ state: "active", lockedBy: "dead", lockedUntil: Date.now() - 1 }).where("id", "=", "stuck").execute();
    await q.add("x", {}, { jobId: "next" });
    const failed: string[] = [];
    const w = new Worker("s", async () => "ok", { pollMs: 5, maxStalledCount: 0, globalConcurrency: 1 });
    w.on("failed", (job, err) => failed.push(`${job.id}:${err.message}`));
    await until(async () => (await q.getJob("next"))?.state === "completed");
    await w.close();
    expect(failed).toEqual([`stuck:${STALLED_REASON}`]);
  });

  it("sweeps finished jobs past their retention", async () => {
    const q = new Queue("k", { keepCompletedMs: 0 });
    await q.add("x", {}, { jobId: "gone" });
    const w = new Worker("k", async () => null, { pollMs: 5 });
    await until(async () => (await q.getJob("gone"))?.state === "completed");
    await w.close();
    expect(await sweepJobs()).toBe(1);
    expect(await q.getJob("gone")).toBeNull();
  });
});
