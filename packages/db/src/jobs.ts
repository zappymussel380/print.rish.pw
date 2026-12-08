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
import { all, get, insert, json, run, sql, transaction } from "./db";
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

  add(name: string, data: D, options: AddOptions = {}): Job<D, R> {
    const merged = { ...this.defaults, ...options };
    const id = options.jobId ?? crypto.randomUUID();
    const now = Date.now();
    const retention: JobRetention = {
      keepCompletedMs: merged.keepCompletedMs,
      keepFailedMs: merged.keepFailedMs,
      keepCompletedCount: merged.keepCompletedCount,
      keepFailedCount: merged.keepFailedCount,
    };
    insert(
      "jobs",
      {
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
      },
      sql`ON CONFLICT ("queue", "id") DO NOTHING`,
    );
    const job = this.getJob(id);
    if (!job) throw new Error(`Job ${this.name}/${id} vanished after add`);
    return job;
  }

  getJob(id: string): Job<D, R> | null {
    const row = get<JobRow>(sql`SELECT * FROM "jobs" WHERE "queue" = ${this.name} AND "id" = ${id}`);
    return row ? toJob<D, R>(row) : null;
  }

  remove(id: string): void {
    run(sql`DELETE FROM "jobs" WHERE "queue" = ${this.name} AND "id" = ${id}`);
  }

  /** Jobs in the given states, oldest first. */
  getJobs(states: JobState[], limit = 1000): Job<D, R>[] {
    if (states.length === 0) return [];
    const rows = all<JobRow>(
      sql`SELECT * FROM "jobs" WHERE "queue" = ${this.name} AND "state" IN ${sql.in(states)} ORDER BY "createdAt" ASC, rowid ASC LIMIT ${limit}`,
    );
    return rows.map((row) => toJob<D, R>(row));
  }

  /** Active + waiting jobs ahead of `id` in processing order, or null when the
   *  job is not active/waiting. Active jobs count as ahead of every waiting one. */
  countAhead(id: string): number | null {
    const ordered = this.getJobs(["active"]);
    const waiting = all<{ id: string }>(
      sql`SELECT "id" FROM "jobs" WHERE "queue" = ${this.name} AND "state" = 'waiting' ORDER BY "runAt" ASC, "createdAt" ASC, rowid ASC`,
    );
    const ids = [...ordered.map((job) => job.id), ...waiting.map((row) => row.id)];
    const index = ids.indexOf(id);
    return index === -1 ? null : index;
  }

  count(states: JobState[]): number {
    return Number(get<{ n: number }>(sql`SELECT count(*) AS "n" FROM "jobs" WHERE "queue" = ${this.name} AND "state" IN ${sql.in(states)}`)?.n ?? 0);
  }

  /** Replace a job's data (BullMQ job.updateData). */
  updateData(id: string, data: D): void {
    run(sql`UPDATE "jobs" SET "data" = ${json(data)} WHERE "queue" = ${this.name} AND "id" = ${id}`);
  }

  /** Delete every job of this queue (tests). */
  obliterate(): void {
    run(sql`DELETE FROM "jobs" WHERE "queue" = ${this.name}`);
  }
}

// ------------------------------------------------------------------- worker

export interface ActiveJob<D = unknown, R = unknown> extends Job<D, R> {
  /** Persist new data for this job (e.g. a public failure reason). */
  updateData(data: D): void;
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
      for (const stalled of this.recoverStalled()) this.emitFailed(stalled, new Error(STALLED_REASON));
      while (!this.closed && this.running < this.options.concurrency) {
        const job = this.claim();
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
  private recoverStalled(): Job<D, R>[] {
    const now = Date.now();
    return transaction(() => {
      const rows = all<JobRow>(
        sql`SELECT * FROM "jobs" WHERE "queue" = ${this.queueName} AND "state" = 'active' AND "lockedUntil" < ${now}`,
      );
      const failed: Job<D, R>[] = [];
      for (const row of rows) {
        const where = sql`WHERE "queue" = ${row.queue} AND "id" = ${row.id}`;
        if (row.stalledCount < this.options.maxStalledCount) {
          run(sql`UPDATE "jobs" SET ${sql.set({ state: "waiting", lockedBy: null, lockedUntil: null, stalledCount: row.stalledCount + 1 })} ${where}`);
        } else {
          const finishedAt = now;
          run(
            sql`UPDATE "jobs" SET ${sql.set({
              state: "failed",
              lockedBy: null,
              lockedUntil: null,
              attemptsMade: row.maxAttempts,
              failedReason: STALLED_REASON,
              finishedAt,
              removeAt: removeAt(row.opts.keepFailedMs, finishedAt),
            })} ${where}`,
          );
          failed.push(
            toJob<D, R>({ ...row, state: "failed", attemptsMade: row.maxAttempts, failedReason: STALLED_REASON, finishedAt }),
          );
        }
      }
      return failed;
    });
  }

  private claim(): JobRow | null {
    const now = Date.now();
    return transaction(() => {
      if (this.options.globalConcurrency !== undefined) {
        const active = get<{ n: number }>(sql`SELECT count(*) AS "n" FROM "jobs" WHERE "queue" = ${this.queueName} AND "state" = 'active'`);
        if (Number(active?.n ?? 0) >= this.options.globalConcurrency) return null;
      }
      const row = get<JobRow>(
        sql`SELECT * FROM "jobs" WHERE "queue" = ${this.queueName} AND "state" = 'waiting' AND "runAt" <= ${now}
            ORDER BY "runAt" ASC, "createdAt" ASC, rowid ASC LIMIT 1`,
      );
      if (!row) return null;
      const lockedUntil = now + this.options.lockDurationMs;
      run(sql`UPDATE "jobs" SET "state" = 'active', "lockedBy" = ${this.workerId}, "lockedUntil" = ${lockedUntil} WHERE "queue" = ${row.queue} AND "id" = ${row.id}`);
      return { ...row, state: "active" as const, lockedBy: this.workerId, lockedUntil };
    });
  }

  /** Update this worker's own lease of `row`; rows changed (0 = lease lost). */
  private updateOwnJob(row: JobRow, values: Record<string, unknown>): number {
    return run(
      sql`UPDATE "jobs" SET ${sql.set(values)} WHERE "queue" = ${row.queue} AND "id" = ${row.id} AND "state" = 'active' AND "lockedBy" = ${this.workerId}`,
    ).changes;
  }

  private async run(row: JobRow): Promise<void> {
    const renew = setInterval(() => {
      try {
        this.updateOwnJob(row, { lockedUntil: Date.now() + this.options.lockDurationMs });
      } catch (error) {
        this.emitError(error);
      }
    }, Math.max(1000, Math.floor(this.options.lockDurationMs / 2)));

    let current: Job<D, R> = toJob<D, R>(row);
    const active: ActiveJob<D, R> = {
      ...current,
      updateData: (data: D) => {
        run(sql`UPDATE "jobs" SET "data" = ${json(data)} WHERE "queue" = ${row.queue} AND "id" = ${row.id}`);
        active.data = data;
      },
    };

    try {
      const result = await this.processor(active);
      clearInterval(renew);
      const finishedAt = Date.now();
      this.updateOwnJob(row, {
        state: "completed",
        lockedBy: null,
        lockedUntil: null,
        attemptsMade: row.attemptsMade + 1,
        returnValue: result === undefined ? null : json(result as JsonValue),
        finishedAt,
        removeAt: removeAt(row.opts.keepCompletedMs, finishedAt),
      });
      this.prune("completed", row.opts.keepCompletedCount);
    } catch (thrown) {
      clearInterval(renew);
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      const attemptsMade = row.attemptsMade + 1;
      const finishedAt = Date.now();
      const retry = attemptsMade < row.maxAttempts;
      let updated = 0;
      try {
        updated = this.updateOwnJob(
          row,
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
        );
      } catch (dbError) {
        this.emitError(dbError);
      }
      if (!retry) {
        try {
          this.prune("failed", row.opts.keepFailedCount);
        } catch (pruneError) {
          this.emitError(pruneError);
        }
      }
      // A lost lease means another worker already recovered the job: stay quiet.
      if (updated === 1) {
        current = { ...current, data: active.data, attemptsMade, state: retry ? "waiting" : "failed", failedReason: error.message };
        this.emitFailed(current, error);
      }
    }
  }

  /** Keep only the newest `keep` finished jobs in `state`. */
  private prune(state: "completed" | "failed", keep: number | undefined): void {
    if (keep === undefined) return;
    const stale = all<{ id: string }>(
      sql`SELECT "id" FROM "jobs" WHERE "queue" = ${this.queueName} AND "state" = ${state}
          ORDER BY "finishedAt" DESC LIMIT 10000 OFFSET ${Math.max(0, keep)}`,
    );
    if (stale.length === 0) return;
    run(sql`DELETE FROM "jobs" WHERE "queue" = ${this.queueName} AND "id" IN ${sql.in(stale.map((r) => r.id))}`);
  }
}

function removeAt(keepMs: number | undefined, finishedAt: number): number | null {
  return keepMs === undefined ? null : finishedAt + Math.max(0, keepMs);
}

/** Delete finished jobs whose retention passed (run periodically by the worker). */
export function sweepJobs(now = Date.now()): number {
  return run(
    sql`DELETE FROM "jobs" WHERE "removeAt" IS NOT NULL AND "removeAt" <= ${now} AND "state" IN ('completed', 'failed')`,
  ).changes;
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
    try {
      queue.add(name, data, {
        ...options,
        keepCompletedMs: keep(options.keepCompletedMs),
        keepFailedMs: keep(options.keepFailedMs),
        keepCompletedCount: undefined,
        keepFailedCount: undefined,
        jobId: `scheduler:${schedulerId}:${slot}`,
      });
    } catch {
      // the next interval tries again
    }
  };
  const timer = setInterval(enqueue, Math.min(everyMs, 60_000));
  return () => clearInterval(timer);
}
