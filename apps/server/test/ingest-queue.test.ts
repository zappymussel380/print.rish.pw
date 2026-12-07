import { beforeEach, describe, expect, it } from "bun:test";
import { Queue, kv } from "@print/db";
import { useTestDatabase } from "@print/db/testing";
import {
  INGEST_ADMISSION_KEY,
  INGEST_ADMISSION_TTL_SECONDS,
  INGEST_MAX_WAITING,
  INGEST_QUEUE,
  type IngestJobData,
  type IngestJobResult,
} from "@print/shared";

const { getIngestCountAhead, releaseIngestAdmission, reserveIngestAdmission } = await import("@/lib/ingest-queue");

let queue: Queue<IngestJobData, IngestJobResult>;
const ticket = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const job = (id: string) => queue.add("ingest", { tmpName: id } as unknown as IngestJobData, { jobId: id });

beforeEach(() => {
  useTestDatabase();
  queue = new Queue<IngestJobData, IngestJobResult>(INGEST_QUEUE);
});

describe("ingest admission", () => {
  it("counts queued work and earlier markers, with a bounded two-hour reservation", async () => {
    await job("queued-1");
    await job("queued-2");
    await expect(reserveIngestAdmission(queue, ticket(1))).resolves.toEqual({ position: 2 });
    await expect(reserveIngestAdmission(queue, ticket(2))).resolves.toEqual({ position: 3 });

    const [marker] = await kv.zMembers(INGEST_ADMISSION_KEY);
    const ttl = marker!.score - Date.now();
    expect(ttl).toBeGreaterThan(INGEST_ADMISSION_TTL_SECONDS * 1000 - 5_000);
    expect(ttl).toBeLessThanOrEqual(INGEST_ADMISSION_TTL_SECONDS * 1000);
  });

  it("returns null at the hard bound, and refuses a ticket admitted twice", async () => {
    for (let i = 0; i < INGEST_MAX_WAITING; i++) await reserveIngestAdmission(queue, ticket(i));
    await expect(reserveIngestAdmission(queue, ticket(999))).resolves.toBeNull();

    useTestDatabase();
    await reserveIngestAdmission(queue, ticket(1));
    await expect(reserveIngestAdmission(queue, ticket(1))).rejects.toThrow("invalid result");
  });

  it("frees expired markers for new uploads", async () => {
    await kv.zAdd(INGEST_ADMISSION_KEY, ticket(1), Date.now() - 1);
    await expect(reserveIngestAdmission(queue, ticket(2))).resolves.toEqual({ position: 0 });
    expect(await kv.zHas(INGEST_ADMISSION_KEY, ticket(1))).toBe(false);
  });

  it("releases only the ticket member", async () => {
    await reserveIngestAdmission(queue, ticket(1));
    await reserveIngestAdmission(queue, ticket(2));
    await releaseIngestAdmission(ticket(1));
    expect((await kv.zMembers(INGEST_ADMISSION_KEY)).map((m) => m.member)).toEqual([ticket(2)]);
  });
});

describe("ingest FIFO position", () => {
  it("counts the active job and older waiting jobs ahead", async () => {
    for (const id of ["active-ticket", "older-ticket", "target-ticket", "newer-ticket"]) await job(id);
    const { db } = await import("@print/db");
    await db().updateTable("jobs").set({ state: "active" }).where("id", "=", "active-ticket").execute();

    await expect(getIngestCountAhead(queue, "target-ticket")).resolves.toBe(2);
  });

  it("returns null when the job is no longer queued", async () => {
    await job("another-ticket");
    await expect(getIngestCountAhead(queue, "target-ticket")).resolves.toBeNull();
  });
});
