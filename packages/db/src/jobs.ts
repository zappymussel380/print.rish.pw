/**
 * A small durable job queue on the `jobs` table — the part of BullMQ this app
 * used: caller-chosen job ids (re-adding an existing id is a no-op), FIFO,
 * per-worker and global concurrency, leases renewed while a job runs, stalled
 * job recovery, fixed-delay retries, and retention of finished jobs.
 *
 * Producers (web) and consumers (worker) are separate processes sharing the
 * SQLite file; consumers poll (default every 500 ms) and claim inside a
 * BEGIN IMMEDIATE transaction, so two workers never take the same job.
 */
import { db, json, sql, transaction } from "./db";
import type { Job as JobRow, JobRetention, JobState, JsonValue } from "./schema";

export type { JobState, JobRetention };

export interface Job<D = unknown, R = unknown> {
  queue: string;
  id: string;
  name: string;
  data: D;
  state: JobState;
  /** Finished attempts (failed or completed), like BullMQ's attemptsMade. */
  attemptsMade: number;
  maxAttempts: number;
  returnValue: R | null;
  failedReason: string | null;
  createdAt: Date;
  finishedAt: number | null;
}

function toJob<D, R>(row: JobRow): Job<D, R> {
  return {
    queue: row.queue,
    id: row.id,
    name: row.name,
    data: row.data as D,
    state: row.state,
    attemptsMade: row.attemptsMade,
    maxAttempts: row.maxAttempts,
    returnValue: (row.returnValue as R | null) ?? null,
    failedReason: row.failedReason,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
  };
}

export interface QueueDefaults extends JobRetention {
  /** Total attempts including the first (BullMQ `attempts`). Default 1. */
  attempts?: number;
  /** Fixed delay before a retry (BullMQ `backoff: { type: "fixed" }`). */
  backoffMs?: number;
}

export interface AddOptions extends QueueDefaults {
  /** Caller-chosen id; adding an id that already exists returns the existing job unchanged. */
  jobId?: string;
  delayMs?: number;
}

export class Queue<D = unknown, R = unknown> {
  constructor(
    readonly name: string,
    readonly defaults: QueueDefaults = {},
  ) {}

  async add(name: string, data: D, options: AddOptions = {}): Promise<Job<D, R>> {
    const merged = { ...this.defaults, ...options };
    const id = options.jobId ?? crypto.randomUUID();
    const now = Date.now();
    const retention: JobRetention = {
      keepCompletedMs: merged.keepCompletedMs,
      keepFailedMs: merged.keepFailedMs,
      keepCompletedCount: merged.keepCompletedCount,
      keepFailedCount: merged.keepFailedCount,
    };
    await db()
      .insertInto("jobs")
      .values({
        queue: this.name,
        id,
        name,
        data: json(data),
        state: "waiting",
        maxAttempts: Math.max(1, merged.attempts ?? 1),
        backoffMs: Math.max(0, merged.backoffMs ?? 0),
        opts: json(retention),
        runAt: now + Math.max(0, options.delayMs ?? 0),
        createdAt: new Date(now),
      })
      .onConflict((oc) => oc.columns(["queue", "id"]).doNothing())
      .execute();
    const job = await this.getJob(id);
    if (!job) throw new Error(`Job ${this.name}/${id} vanished after add`);
    return job;
  }

  async getJob(id: string): Promise<Job<D, R> | null> {
    const row = await db()
      .selectFrom("jobs")
      .selectAll()
      .where("queue", "=", this.name)
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toJob<D, R>(row) : null;
  }

  async remove(id: string): Promise<void> {
    await db().deleteFrom("jobs").where("queue", "=", this.name).where("id", "=", id).execute();
  }

  /** Jobs in the given states, oldest first. */
  async getJobs(states: JobState[], limit = 1000): Promise<Job<D, R>[]> {
    if (states.length === 0) return [];
    const rows = await db()
      .selectFrom("jobs")
      .selectAll()
      .where("queue", "=", this.name)
      .where("state", "in", states)
      .orderBy("createdAt", "asc")
      .orderBy(sql`rowid`, "asc")
      .limit(limit)
      .execute();
    return rows.map((row) => toJob<D, R>(row));
  }

  /** Active + waiting jobs ahead of `id` in processing order, or null when the
   *  job is not active/waiting. Active jobs count as ahead of every waiting one. */
  async countAhead(id: string): Promise<number | null> {
    const ordered = await this.getJobs(["active"]);
    const waiting = await db()
      .selectFrom("jobs")
      .select("id")
      .where("queue", "=", this.name)
      .where("state", "=", "waiting")
      .orderBy("runAt", "asc")
      .orderBy("createdAt", "asc")
      .orderBy(sql`rowid`, "asc")
      .execute();
    const ids = [...ordered.map((job) => job.id), ...waiting.map((row) => row.id)];
    const index = ids.indexOf(id);
    return index === -1 ? null : index;
  }

  async count(states: JobState[]): Promise<number> {
    const row = await db()
      .selectFrom("jobs")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("queue", "=", this.name)
      .where("state", "in", states)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /** Replace a job's data (BullMQ job.updateData). */
  async updateData(id: string, data: D): Promise<void> {
    await db().updateTable("jobs").set({ data: json(data) }).where("queue", "=", this.name).where("id", "=", id).execute();
  }

  /** Delete every job of this queue (tests). */
  async obliterate(): Promise<void> {
    await db().deleteFrom("jobs").where("queue", "=", this.name).execute();
  }
}

// ------------------------------------------------------------------- worker

export interface ActiveJob<D = unknown, R = unknown> extends Job<D, R> {
  /** Persist new data for this job (e.g. a public failure reason). */
  updateData(data: D): Promise<void>;
}

export interface WorkerOptions {
  /** Jobs this process runs at once. Default 1. */
  concurrency?: number;
  /** Jobs the whole queue runs at once across processes. Default unlimited. */
  globalConcurrency?: number;
  /** Lease length; renewed every half lease while the job runs. Default 30 s. */
  lockDurationMs?: number;
  /** Times an expired lease is requeued before the job fails. Default 1 (BullMQ). */
  maxStalledCount?: number;
  pollMs?: number;
}

type FailedHandler<D, R> = (job: Job<D, R>, error: Error) => void;

export const STALLED_REASON = "job stalled more than allowable limit";

export class Worker<D = unknown, R = unknown> {
  private readonly workerId = crypto.randomUUID();
  private readonly options: Required<Omit<WorkerOptions, "globalConcurrency">> & { globalConcurrency?: number };
  private running = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly failedHandlers: FailedHandler<D, R>[] = [];
  private readonly errorHandlers: ((error: unknown) => void)[] = [];

  constructor(
    readonly queueName: string,
    private readonly processor: (job: ActiveJob<D, R>) => Promise<R>,
    options: WorkerOptions = {},
  ) {
    this.options = {
      concurrency: Math.max(1, options.concurrency ?? 1),
      globalConcurrency: options.globalConcurrency,
      lockDurationMs: options.lockDurationMs ?? 30_000,
      maxStalledCount: options.maxStalledCount ?? 1,
      pollMs: options.pollMs ?? 500,
    };
    queueMicrotask(() => this.tick());
  }

  on(event: "failed", handler: FailedHandler<D, R>): this;
  on(event: "error", handler: (error: unknown) => void): this;
  on(event: "failed" | "error", handler: FailedHandler<D, R> | ((error: unknown) => void)): this {
    if (event === "failed") this.failedHandlers.push(handler as FailedHandler<D, R>);
    else this.errorHandlers.push(handler as (error: unknown) => void);
    return this;
  }

  /** Stop claiming and wait for running jobs to finish. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled([...this.inFlight]);
  }

  private schedule(delay: number) {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), delay);
  }

  private emitError(error: unknown) {
    for (const handler of this.errorHandlers) handler(error);
  }

  private emitFailed(job: Job<D, R>, error: Error) {
    for (const handler of this.failedHandlers) {
      try {
        handler(job, error);
      } catch (handlerError) {
        this.emitError(handlerError);
      }
    }
  }

  private async tick(): Promise<void> {
    if (this.closed) return;
    try {
      for (const stalled of await this.recoverStalled()) this.emitFailed(stalled, new Error(STALLED_REASON));
      while (!this.closed && this.running < this.options.concurrency) {
        const job = await this.claim();
        if (!job) break;
        this.running += 1;
        const run = this.run(job).finally(() => {
          this.running -= 1;
          this.inFlight.delete(run);
          this.schedule(0);
        });
        this.inFlight.add(run);
      }
    } catch (error) {
      this.emitError(error);
    }
    this.schedule(this.options.pollMs);
  }

  /** Expired leases: requeue (up to maxStalledCount) or fail. Returns failed jobs. */
  private async recoverStalled(): Promise<Job<D, R>[]> {
    const now = Date.now();
    return transaction(async (tx) => {
      const rows = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("queue", "=", this.queueName)
        .where("state", "=", "active")
        .where("lockedUntil", "<", now)
        .execute();
      const failed: Job<D, R>[] = [];
      for (const row of rows) {
        if (row.stalledCount < this.options.maxStalledCount) {
          await tx
            .updateTable("jobs")
            .set({ state: "waiting", lockedBy: null, lockedUntil: null, stalledCount: row.stalledCount + 1 })
            .where("queue", "=", row.queue)
            .where("id", "=", row.id)
            .execute();
        } else {
          const finishedAt = now;
          await tx
            .updateTable("jobs")
            .set({
              state: "failed",
              lockedBy: null,
              lockedUntil: null,
              attemptsMade: row.maxAttempts,
              failedReason: STALLED_REASON,
              finishedAt,
              removeAt: removeAt(row.opts.keepFailedMs, finishedAt),
            })
            .where("queue", "=", row.queue)
            .where("id", "=", row.id)
            .execute();
          failed.push(
            toJob<D, R>({ ...row, state: "failed", attemptsMade: row.maxAttempts, failedReason: STALLED_REASON, finishedAt }),
          );
        }
      }
      return failed;
    });
  }

  private async claim(): Promise<JobRow | null> {
    const now = Date.now();
    return transaction(async (tx) => {
      if (this.options.globalConcurrency !== undefined) {
        const active = await tx
          .selectFrom("jobs")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .where("queue", "=", this.queueName)
          .where("state", "=", "active")
          .executeTakeFirstOrThrow();
        if (Number(active.n) >= this.options.globalConcurrency) return null;
      }
      const row = await tx
        .selectFrom("jobs")
        .selectAll()
        .where("queue", "=", this.queueName)
        .where("state", "=", "waiting")
        .where("runAt", "<=", now)
        .orderBy("runAt", "asc")
        .orderBy("createdAt", "asc")
        .orderBy(sql`rowid`, "asc")
        .limit(1)
        .executeTakeFirst();
      if (!row) return null;
      const lockedUntil = now + this.options.lockDurationMs;
      await tx
        .updateTable("jobs")
        .set({ state: "active", lockedBy: this.workerId, lockedUntil })
        .where("queue", "=", row.queue)
        .where("id", "=", row.id)
        .execute();
      return { ...row, state: "active" as const, lockedBy: this.workerId, lockedUntil };
    });
  }

  private ownJob(row: JobRow) {
    return db()
      .updateTable("jobs")
      .where("queue", "=", row.queue)
      .where("id", "=", row.id)
      .where("state", "=", "active")
      .where("lockedBy", "=", this.workerId);
  }

  private async run(row: JobRow): Promise<void> {
    const renew = setInterval(() => {
      void this.ownJob(row)
        .set({ lockedUntil: Date.now() + this.options.lockDurationMs })
        .execute()
        .catch((error: unknown) => this.emitError(error));
    }, Math.max(1000, Math.floor(this.options.lockDurationMs / 2)));

    let current: Job<D, R> = toJob<D, R>(row);
    const active: ActiveJob<D, R> = {
      ...current,
      updateData: async (data: D) => {
        await db().updateTable("jobs").set({ data: json(data) }).where("queue", "=", row.queue).where("id", "=", row.id).execute();
        active.data = data;
      },
    };

    try {
      const result = await this.processor(active);
      clearInterval(renew);
      const finishedAt = Date.now();
      await this.ownJob(row)
        .set({
          state: "completed",
          lockedBy: null,
          lockedUntil: null,
          attemptsMade: row.attemptsMade + 1,
          returnValue: result === undefined ? null : json(result as JsonValue),
          finishedAt,
          removeAt: removeAt(row.opts.keepCompletedMs, finishedAt),
        })
        .execute();
      await this.prune("completed", row.opts.keepCompletedCount);
    } catch (thrown) {
      clearInterval(renew);
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      const attemptsMade = row.attemptsMade + 1;
      const finishedAt = Date.now();
      const retry = attemptsMade < row.maxAttempts;
      const update = await this.ownJob(row)
        .set(
          retry
            ? { state: "waiting", lockedBy: null, lockedUntil: null, attemptsMade, failedReason: error.message, runAt: finishedAt + row.backoffMs }
            : {
                state: "failed",
                lockedBy: null,
                lockedUntil: null,
                attemptsMade,
                failedReason: error.message,
                finishedAt,
                removeAt: removeAt(row.opts.keepFailedMs, finishedAt),
              },
        )
        .executeTakeFirst()
        .catch((dbError: unknown) => {
          this.emitError(dbError);
          return null;
        });
      if (!retry) await this.prune("failed", row.opts.keepFailedCount).catch((e: unknown) => this.emitError(e));
      // A lost lease means another worker already recovered the job: stay quiet.
      if (update && Number(update.numUpdatedRows) === 1) {
        current = { ...current, data: active.data, attemptsMade, state: retry ? "waiting" : "failed", failedReason: error.message };
        this.emitFailed(current, error);
      }
    }
  }

  /** Keep only the newest `keep` finished jobs in `state`. */
  private async prune(state: "completed" | "failed", keep: number | undefined) {
    if (keep === undefined) return;
    const stale = await db()
      .selectFrom("jobs")
      .select("id")
      .where("queue", "=", this.queueName)
      .where("state", "=", state)
      .orderBy("finishedAt", "desc")
      .offset(Math.max(0, keep))
      .limit(10_000)
      .execute();
    if (stale.length === 0) return;
    await db()
      .deleteFrom("jobs")
      .where("queue", "=", this.queueName)
      .where(
        "id",
        "in",
        stale.map((r) => r.id),
      )
      .execute();
  }
}

function removeAt(keepMs: number | undefined, finishedAt: number): number | null {
  return keepMs === undefined ? null : finishedAt + Math.max(0, keepMs);
}

/** Delete finished jobs whose retention passed (run periodically by the worker). */
export async function sweepJobs(now = Date.now()): Promise<number> {
  const result = await db()
    .deleteFrom("jobs")
    .where("removeAt", "is not", null)
    .where("removeAt", "<=", now)
    .where("state", "in", ["completed", "failed"])
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/**
 * Enqueue `name` on `queue` every `everyMs` (BullMQ job scheduler). The job id
 * is derived from the interval slot, so several worker processes calling this
 * still produce one job per interval.
 */
export function repeatEvery<D>(
  queue: Queue<D>,
  schedulerId: string,
  everyMs: number,
  name: string,
  data: D,
  options: Omit<AddOptions, "jobId"> = {},
): () => void {
  // The slot's job must outlive the slot: if it were swept earlier, the next
  // tick would re-add the same slot id and run the job again.
  const keep = (ms: number | undefined) => Math.max(ms ?? 0, everyMs);
  const enqueue = () => {
    const slot = Math.floor(Date.now() / everyMs);
    void queue
      .add(name, data, {
        ...options,
        keepCompletedMs: keep(options.keepCompletedMs),
        keepFailedMs: keep(options.keepFailedMs),
        keepCompletedCount: undefined,
        keepFailedCount: undefined,
        jobId: `scheduler:${schedulerId}:${slot}`,
      })
      .catch(() => {});
  };
  const timer = setInterval(enqueue, Math.min(everyMs, 60_000));
  return () => clearInterval(timer);
}
