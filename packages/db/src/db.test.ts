import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { all, get, insert, json, newId, run, sql, transaction, useDatabase, closeDatabase, rawDatabase, isUniqueViolation } from "./db";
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
    insert("UploadedModel", {
      id,
      sessionId: newId(),
      originalName: "a.stl",
      storedPath: "/x",
      fileHash: "a".repeat(64),
      sizeBytes: 10,
      format: "stl",
      defaultConfig: json({ material: "PLA" }),
      submittedAt: at,
      sourceConfig: undefined,
    });
    const row = get<{ submittedAt: Date; createdAt: Date; defaultConfig: unknown; lockedConfig: unknown; sourceConfig: unknown }>(
      sql`SELECT * FROM "UploadedModel" WHERE "id" = ${id}`,
    )!;
    expect(row.submittedAt).toEqual(at);
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(Math.abs(row.createdAt.getTime() - Date.now())).toBeLessThan(5000);
    expect(row.defaultConfig).toEqual({ material: "PLA" });
    expect(row.lockedConfig).toBeNull();
    expect(row.sourceConfig).toBeNull();
  });

  it("enforces enum checks and unique keys", async () => {
    const base = {
      attemptId: newId(),
      fileHash: "b".repeat(64),
      settingsKey: "k",
      settingsJson: json({}),
      slicerVersion: "",
    };
    insert("SliceResult", { id: newId(), ...base });
    let dup: unknown;
    try {
      insert("SliceResult", { id: newId(), ...base });
    } catch (error) {
      dup = error;
    }
    expect(isUniqueViolation(dup)).toBe(true);
    expect(() => insert("SliceResult", { id: newId(), ...base, settingsKey: "k2", status: "BOGUS" })).toThrow();
  });
});

describe("sql", () => {
  it("binds every interpolated value as a parameter, never as SQL text", () => {
    const evil = `x'); DROP TABLE "AppSetting"; --`;
    const q = sql`SELECT * FROM "AppSetting" WHERE "key" = ${evil} AND ${sql`"value" IS NOT ${null}`}`;
    expect(q.text).toBe(`SELECT * FROM "AppSetting" WHERE "key" = ? AND "value" IS NOT ?`);
    expect(q.params).toEqual([evil, null]);
    putSetting(evil, 1);
    expect(getSetting(evil)).toBe(1);
    expect(all(sql`SELECT "key" FROM "AppSetting"`)).toEqual([{ key: evil }]);
  });

  it("builds IN lists, SET lists and checked identifiers", () => {
    expect(sql`x IN ${sql.in([1, 2])}`.text).toBe("x IN (?, ?)");
    putSetting("a", 1);
    expect(all(sql`SELECT "key" FROM "AppSetting" WHERE "key" IN ${sql.in([])}`)).toEqual([]);
    const set = sql.set({ a: 1, b: undefined, c: null });
    expect(set.text).toBe(`"a" = ?, "c" = ?`);
    expect(set.params).toEqual([1, null]);
    expect(() => sql.id(`a"; DROP`)).toThrow();
    expect(() => sql.set({ "x = 1 --": 1 })).toThrow();
  });

  it("converts Date and boolean parameters", () => {
    const at = new Date("2026-01-02T03:04:05.678Z");
    expect(get<{ v: number; b: number }>(sql`SELECT ${at} AS "v", ${true} AS "b"`)).toEqual({ v: at.getTime(), b: 1 });
  });

  it("reports changed rows", () => {
    putSetting("a", 1);
    expect(run(sql`UPDATE "AppSetting" SET "value" = ${json(2)} WHERE "key" = ${"a"}`).changes).toBe(1);
    expect(run(sql`DELETE FROM "AppSetting" WHERE "key" = ${"missing"}`).changes).toBe(0);
  });
});

describe("transaction", () => {
  it("rolls back on error and lets nested calls join", () => {
    expect(() =>
      transaction(() => {
        putSetting("a", 1);
        transaction(() => putSetting("b", 2));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(getSetting("a")).toBeNull();
    expect(getSetting("b")).toBeNull();
    transaction(() => putSetting("a", 3));
    expect(getSetting("a")).toBe(3);
  });

  it("refuses an async body and rolls it back", () => {
    expect(() => transaction((async () => putSetting("x", 1)) as never)).toThrow(/synchronous/);
    expect(getSetting("x")).toBeNull();
    // The connection is usable afterwards (no transaction left open).
    transaction(() => putSetting("y", 1));
    expect(getSetting("y")).toBe(1);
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
    run(sql`UPDATE "jobs" SET "state" = 'active', "lockedBy" = 'dead', "lockedUntil" = ${Date.now() - 1} WHERE "id" = 'stuck'`);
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
