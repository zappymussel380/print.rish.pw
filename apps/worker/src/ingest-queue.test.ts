import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { Queue, Worker, all, kv, sql, type ActiveJob, type UploadedModel } from "@print/db";
import { useTestDatabase } from "@print/db/testing";
import {
  INGEST_ADMISSION_KEY,
  INGEST_QUEUE,
  UPLOAD_STORAGE_RESERVATION_KEY,
  type IngestJobData,
  type IngestJobResult,
} from "@print/shared";
const __actual = [
  { ...(await import("./config.js")) } as typeof import("./config.js"),
] as const;

/**
 * The upload ingest pipeline end to end on the database queue: two uploads
 * from one session, processed FIFO by one consumer, the second refused by the
 * session's model cap — and every admission marker, reservation and temp file
 * cleaned either way.
 */

const state = vi.hoisted(() => ({ dir: "" }));
vi.mock("./config.js", async () => ({ ...__actual[0], ...(await (async () => ({
  printerSpec: { ...(await import("@print/shared")).UNCONFIGURED_PRINTER_SPEC, bedMm: [256, 256, 256] },
  config: {
    get uploadDir() {
      return state.dir;
    },
    maxUploadBytes: 10 * 1024 * 1024,
    maxSessionUploadBytes: 20 * 1024 * 1024,
    maxModelsPerSession: 1,
    storageReserveBytes: 1,
    thumbSize: 64,
    storageUid: typeof process.getuid === "function" ? process.getuid() : 1001,
    storageGid: typeof process.getgid === "function" ? process.getgid() : 1001,
    parserUid: typeof process.getuid === "function" ? process.getuid() : 1003,
    parserGid: typeof process.getgid === "function" ? process.getgid() : 3100,
    get parseWorkRoot() {
      return join(state.dir, "parse-work");
    },
    parseTimeoutMs: 60_000,
    stepConvertBin: "/nonexistent",
    stepConvertTimeoutMs: 30_000,
  },
}))()) }));

const { INGEST_WORKER_OPTIONS, processIngestJob } = await import("./ingest");
const getIngestCountAhead = (q: Queue<IngestJobData, IngestJobResult>, id: string) => q.countAhead(id);

const PARSE = {
  childCommand: [process.execPath, resolve(process.cwd(), "src/parse-child.ts")],
  sandbox: false,
};
const log = { info: vi.fn(), warn: vi.fn() } as never;
const store = { zrem: async (key: string, member: string) => kv.zRem(key, member) };
const sessionId = randomUUID();
let cube = Buffer.alloc(0);
let worker: Worker<IngestJobData, IngestJobResult> | undefined;

function deferred() {
  let resolveIt!: () => void;
  const promise = new Promise<void>((done) => (resolveIt = done));
  return { promise, resolve: resolveIt };
}

function jobData(tmpName: string, originalName: string): IngestJobData {
  return {
    tmpName,
    sessionId,
    originalName,
    format: "stl",
    sizeBytes: cube.length,
    sha256: createHash("sha256").update(cube).digest("hex"),
    reservationMember: `${cube.length}:${randomUUID()}`,
  };
}

async function until(check: () => Promise<boolean>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeEach(async () => {
  useTestDatabase();
  state.dir = await mkdtemp(join(tmpdir(), "print-ingest-queue-"));
  await mkdir(join(state.dir, "tmp"), { recursive: true });
  cube = await readFile(resolve(process.cwd(), "../../packages/geometry/fixtures/cube.stl"));
});
afterEach(async () => {
  await worker?.close();
  worker = undefined;
  if (state.dir) await rm(state.dir, { recursive: true, force: true });
});

describe("worker upload ingest queue", () => {
  it("processes FIFO at concurrency one and cleans success and limit-failure state", { timeout: 60_000 }, async () => {
    const queue = new Queue<IngestJobData, IngestJobResult>(INGEST_QUEUE, { attempts: 1 });
    const [firstTicket, secondTicket] = [randomUUID(), randomUUID()];
    const first = jobData(randomUUID(), "first-cube.stl");
    const second = jobData(randomUUID(), "second-cube.stl");
    const tmp = (data: IngestJobData) => join(state.dir, "tmp", data.tmpName);
    for (const data of [first, second]) await writeFile(tmp(data), cube, { mode: 0o600 });
    for (const [data, ticket] of [[first, firstTicket], [second, secondTicket]] as const) {
      await kv.zAdd(UPLOAD_STORAGE_RESERVATION_KEY, data.reservationMember, Date.now() + 60_000);
      await kv.zAdd(INGEST_ADMISSION_KEY, ticket, Date.now() + 60_000);
    }

    await queue.add("ingest", first, { jobId: firstTicket });
    await queue.add("ingest", second, { jobId: secondTicket });
    expect(await getIngestCountAhead(queue, firstTicket)).toBe(0);
    expect(await getIngestCountAhead(queue, secondTicket)).toBe(1);

    const firstEntered = deferred();
    const firstRelease = deferred();
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    let modelsBeforeSecond = -1;

    // Two consumers, like two worker processes: global concurrency still holds it to one.
    const processor = async (job: ActiveJob<IngestJobData, IngestJobResult>) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(job.id);
      try {
        if (job.id === firstTicket) {
          firstEntered.resolve();
          await firstRelease.promise;
        } else {
          modelsBeforeSecond = all(sql`SELECT "id" FROM "UploadedModel" WHERE "sessionId" = ${sessionId}`).length;
        }
        return await processIngestJob(job, { store, log, parse: PARSE });
      } finally {
        active -= 1;
      }
    };
    worker = new Worker(INGEST_QUEUE, processor, { ...INGEST_WORKER_OPTIONS, pollMs: 20 });
    const other = new Worker(INGEST_QUEUE, processor, { ...INGEST_WORKER_OPTIONS, pollMs: 20 });
    await firstEntered.promise;
    await new Promise((r) => setTimeout(r, 100)); // give the second consumer a chance to misbehave

    expect((await queue.getJob(firstTicket))?.state).toBe("active");
    expect((await queue.getJob(secondTicket))?.state).toBe("waiting");
    expect(await getIngestCountAhead(queue, secondTicket)).toBe(1);
    firstRelease.resolve();

    await until(async () => (await queue.getJob(secondTicket))?.state === "failed");
    await other.close();

    const firstJob = (await queue.getJob(firstTicket))!;
    const secondJob = (await queue.getJob(secondTicket))!;
    expect(firstJob.state).toBe("completed");
    expect(secondJob.failedReason).toContain("Ingest failed (TOO_MANY_MODELS)");
    expect(secondJob.data.publicFailure).toMatchObject({ code: "TOO_MANY_MODELS" });
    expect(order).toEqual([firstTicket, secondTicket]);
    expect(maxActive).toBe(1);
    expect(modelsBeforeSecond).toBe(1);

    const rows = all<UploadedModel>(sql`SELECT * FROM "UploadedModel" WHERE "sessionId" = ${sessionId}`);
    expect(rows.map((r) => r.originalName)).toEqual(["first-cube.stl"]);
    expect(firstJob.returnValue?.models[0]?.id).toBe(rows[0]!.id);
    await expect(access(rows[0]!.storedPath)).resolves.toBeFalsy();

    for (const data of [first, second]) {
      await expect(access(tmp(data))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await kv.zHas(UPLOAD_STORAGE_RESERVATION_KEY, data.reservationMember)).toBe(false);
    }
    expect(await kv.zHas(INGEST_ADMISSION_KEY, firstTicket)).toBe(false);
    expect(await kv.zHas(INGEST_ADMISSION_KEY, secondTicket)).toBe(false);
  });
});
