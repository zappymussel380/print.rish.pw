import { access, chmod, chown, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createLogger } from "@print/shared/logger";
import { Queue, Worker, closeDatabase, databasePath, findModel, findSlice, get, json, kv, run, sql, repeatEvery, sweepJobs, type ActiveJob } from "@print/db";
import {
  WORKER_HEARTBEAT_KEY,
  INGEST_QUEUE,
  SLICER_PROFILE_QUEUE,
  SLICE_QUEUE,
  SLICE_PIPELINE_VERSION,
  UUID_RE,
  printerReady,
  sliceArtifactKey,
  slicerProfileJobId,
  sliceSettingsSchema,
  type IngestJobData,
  type IngestJobResult,
  type SliceJobData,
  type SliceProgressStage,
  type SlicerProfileJobData,
  MAINTENANCE_QUEUE,
  RETENTION_BOUNDS,
  type PurgeJobData,
} from "@print/shared";
import { config, filamentProfile } from "./config.js";
import { INGEST_WORKER_OPTIONS, processIngestJob, terminalCleanup } from "./ingest.js";
import { renderThumbnailIsolated } from "./parse-runner.js";
import { runSlice } from "./orca.js";
import { activeProfileSet } from "./profile-set.js";
import { folderPeers, syncProfilesFolder } from "./profile-folder.js";
import { markBatchFailed, orcaIndex, processProfileBatch } from "./profile-test.js";
import { slicerPool } from "./slicer-pool.js";
import { loadRetentionPolicy, runRetention } from "./retention.js";
import {
  claimSliceAttempt,
  failLiveSliceAttempt,
  updateRunningSliceAttempt,
  type SliceAttemptIdentity,
} from "./slice-state.js";

const log = createLogger();

if (!SLICE_PIPELINE_VERSION.includes(`orca-${config.slicerVersion}-`)) {
  throw new Error(
    `ORCA_VERSION ${config.slicerVersion} does not match slice cache version ${SLICE_PIPELINE_VERSION}`,
  );
}

const runningAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!runningAsRoot && !config.allowInsecureSlicer && !config.stubSlicer) {
  throw new Error(
    "Refusing to run Orca under the credential-bearing worker UID; use the hardened container or explicitly set ALLOW_INSECURE_SLICER=true for local development",
  );
}
if (
  config.slicerUid < 1000 ||
  config.slicerGid < 1000 ||
  config.slicerUid + config.concurrency >= 65_000 ||
  config.slicerGid + config.concurrency >= 65_000 ||
  (config.storageUid >= config.slicerUid &&
    config.storageUid < config.slicerUid + config.concurrency) ||
  (config.storageGid >= config.slicerGid &&
    config.storageGid < config.slicerGid + config.concurrency)
) {
  throw new Error("Slicer UID/GID range must be non-root, bounded, and distinct from storage ownership");
}
if (!runningAsRoot && !config.stubSlicer) {
  log.warn("ALLOW_INSECURE_SLICER is enabled; Orca can access worker credentials and uploads");
}
if (config.stubSlicer) {
  log.warn("STUB_SLICER is enabled; slice measurements are synthetic and must not be used for orders");
}

async function processJob(job: ActiveJob<SliceJobData>): Promise<void> {
  const { sliceResultId, attemptId, modelId, fileHash, settingsKey: queuedSettingsKey } = job.data;
  if (!UUID_RE.test(sliceResultId) || !UUID_RE.test(attemptId) || !UUID_RE.test(modelId)) {
    throw new Error("Queue job contains invalid identifiers");
  }
  const parsedSettings = sliceSettingsSchema.safeParse(job.data.settings);
  if (!parsedSettings.success) {
    throw new Error("Queue job contains invalid slice settings");
  }
  const settings = parsedSettings.data;
  const [model, sliceResult] = await Promise.all([
    findModel(modelId),
    findSlice(sliceResultId),
  ]);
  if (!model || model.fileHash !== fileHash) throw new Error("Queue job model does not match the database");
  if (
    !sliceResult ||
    sliceResult.fileHash !== fileHash ||
    sliceResult.settingsKey !== queuedSettingsKey
  ) {
    throw new Error("Queue job slice result does not match the database");
  }
  // A retry deliberately has a new queue generation. An older job can still
  // be finishing queue bookkeeping; treating it as a no-op is expected.
  if (sliceResult.attemptId !== attemptId) {
    log.info({ sliceResultId, attemptId }, "ignored stale slice attempt");
    return;
  }
  const storedPath = resolve(model.storedPath);
  const expectedPath = resolve(config.uploadDir, `${model.id}.${model.format}`);
  if (storedPath !== expectedPath || !["stl", "3mf", "obj", "amf"].includes(model.format)) {
    throw new Error("Queue job resolved outside the model storage root");
  }
  // The owner's live presets in advanced mode, the installer's set otherwise.
  const profileSet = await activeProfileSet();
  // No printer set up yet (or only the generic stand-in of own-presets mode):
  // the web takes no quotes then, so a job here is stale or forged.
  if (!printerReady(profileSet.spec)) {
    throw new Error("No printer is set up yet: refusing to slice for a customer");
  }
  // No built-in filament presets: a material without the owner's live preset
  // isn't on sale, so a job for one is stale or forged.
  try {
    await access(join(profileSet.dir, filamentProfile(settings.material)));
  } catch {
    throw new Error(`No filament preset for ${settings.material}: refusing to slice for a customer`);
  }
  if (
    // The key names the printer — and in advanced mode the revision of the
    // owner's presets: a job keyed for other profiles than these must not be
    // sliced (or cached) with them.
    sliceArtifactKey(
      model.format as "stl" | "3mf" | "obj" | "amf",
      parsedSettings.data,
      profileSet.spec.id,
    ) !== queuedSettingsKey
  ) {
    throw new Error("Queue job cache identity does not match the model format/settings");
  }
  // Job ids are queue-controlled input. Never place one in a filesystem
  // path: a forged "../../..." id would otherwise reach recursive rm as root.
  const workDir = join(config.workRoot, `${sliceResultId}-${attemptId}`);
  const attempt: SliceAttemptIdentity = {
    id: sliceResultId,
    attemptId,
    fileHash,
    settingsKey: queuedSettingsKey,
  };

  const claimed = await claimSliceAttempt(attempt, {
    status: "RUNNING",
    progressPct: 1,
    progressStage: "preparing",
    progressMessage: "Preparing model",
    progressUpdatedAt: new Date(),
  });
  if (!claimed) {
    log.info({ sliceResultId, attemptId }, "ignored non-live slice attempt");
    return;
  }

  let lastProgress = 1;
  let queuedProgress: { percent: number; message: string; stage: SliceProgressStage } | null = null;
  let progressWriter: Promise<void> | null = null;
  let lastProgressWriteAt = 0;

  const drainProgress = async (): Promise<void> => {
    while (queuedProgress) {
      const next = queuedProgress;
      queuedProgress = null;
      const delay = Math.max(0, 1000 - (Date.now() - lastProgressWriteAt));
      if (delay > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      try {
        await updateRunningSliceAttempt(attempt, {
          progressPct: next.percent,
          progressStage: next.stage,
          progressMessage: next.message,
          progressUpdatedAt: new Date(),
        });
      } catch (err) {
        log.warn({ sliceResultId, err: String(err) }, "slice progress update failed");
      }
      lastProgressWriteAt = Date.now();
    }
  };

  const scheduleProgressWrite = () => {
    if (progressWriter) return;
    progressWriter = drainProgress().finally(() => {
      progressWriter = null;
      if (queuedProgress) scheduleProgressWrite();
    });
  };

  const reportProgress = (progress: { percent: number; message: string }) => {
    const percent = Math.min(97, Math.max(1, Math.round(progress.percent)));
    const message = progress.message.slice(0, 120);
    // Orca controls this stream. Ignore same-percent message churn and retain
    // only the newest advance; at most one DB write per second can be pending.
    if (percent <= lastProgress) return;
    lastProgress = percent;
    const stage: SliceProgressStage =
      percent < 3 ? "preparing" : percent >= 96 ? "finalizing" : "slicing";
    queuedProgress = { percent, message, stage };
    scheduleProgressWrite();
  };

  const identity = await slicerPool.acquire();
  try {
    const outcome = await runSlice(
      {
        storedPath,
        fileHash,
        sizeBytes: model.sizeBytes,
        format: model.format,
      },
      settings,
      workDir,
      identity,
      reportProgress,
      profileSet,
    );
    while (progressWriter) await progressWriter;

    if (!outcome.ok) {
      const persisted = await updateRunningSliceAttempt(attempt, {
        status: "FAILED",
        slicerVersion: outcome.slicerVersion,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        progressStage: "failed",
        progressMessage: "Slicing failed",
        progressUpdatedAt: new Date(),
        rawMeta: outcome.rawMeta == null ? null : json(outcome.rawMeta),
        completedAt: new Date(),
      });
      if (persisted) {
        log.warn({ modelId, sliceResultId, code: outcome.errorCode }, "slice failed");
      } else {
        log.info({ sliceResultId, attemptId }, "discarded stale slice failure");
      }
      return;
    }

    const finalizing = await updateRunningSliceAttempt(attempt, {
      status: "RUNNING",
      progressPct: 98,
      progressStage: "finalizing",
      progressMessage: "Building model preview",
      progressUpdatedAt: new Date(),
      filamentGrams: outcome.filamentGrams,
      filamentMm: outcome.filamentMm,
      printSeconds: outcome.printSeconds,
      supportGrams: outcome.supportGrams,
      slicerVersion: outcome.slicerVersion,
      rawMeta: outcome.rawMeta == null ? null : json(outcome.rawMeta),
    });
    if (!finalizing) {
      log.info({ sliceResultId, attemptId }, "discarded stale slice result");
      return;
    }

    await ensureThumbnail(modelId, storedPath, model.format);
    const completed = await updateRunningSliceAttempt(attempt, {
      status: "DONE",
      progressPct: 100,
      progressStage: "complete",
      progressMessage: "Quote data ready",
      progressUpdatedAt: new Date(),
      completedAt: new Date(),
    });
    if (completed) {
      log.info({ modelId, sliceResultId, grams: outcome.filamentGrams }, "slice done");
    } else {
      log.info({ sliceResultId, attemptId }, "discarded stale slice completion");
    }
  } finally {
    try {
      await rm(workDir, { recursive: true, force: true });
    } finally {
      slicerPool.release(identity);
    }
  }
}

/** Render + persist a model thumbnail once (first slice wins). Thumbnails live
 *  beside the model file so web and worker agree on the path regardless of cwd. */
async function ensureThumbnail(modelId: string, storedPath: string, format: string): Promise<void> {
  const model = await findModel(modelId);
  if (!model || model.thumbPath) return;
  if (!["stl", "3mf", "obj", "amf"].includes(format)) return;

  try {
    // The isolated runner re-verifies size and hash while staging, then parses
    // and rasterizes in the sandboxed child so a pathological stored model
    // cannot block the event loop or take down the orchestrator.
    const png = await renderThumbnailIsolated({
      jobId: modelId,
      sourcePath: storedPath,
      sizeBytes: model.sizeBytes,
      sha256: model.fileHash,
      format: format as "stl" | "3mf" | "obj" | "amf",
    });

    const thumbDir = join(dirname(storedPath), "thumbs");
    await mkdir(thumbDir, { recursive: true, mode: 0o700 });
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      await chown(thumbDir, config.storageUid, config.storageGid);
    }
    await chmod(thumbDir, 0o700);
    const thumbPath = join(thumbDir, `${modelId}.png`);
    await writeFile(thumbPath, png, { flag: "wx", mode: 0o600 });
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      await chown(thumbPath, config.storageUid, config.storageGid);
    }
    await chmod(thumbPath, 0o600);

    run(sql`UPDATE "UploadedModel" SET "thumbPath" = ${thumbPath} WHERE "id" = ${modelId}`);
  } catch (err) {
    // A thumbnail is a nicety; never fail the slice because of it.
    log.warn({ modelId, err: String(err) }, "thumbnail render failed");
  }
}

// The api container (uid 1001) shares this SQLite file. Running as root, the
// first open here may create the -wal/-shm sidecars root-owned, which would
// lock the api out of writing. Open now and hand all three to the storage uid;
// they persist for as long as this process keeps its connection.
get(sql`SELECT "name" FROM "schema_migrations" LIMIT 1`);
if (runningAsRoot && databasePath() !== ":memory:") {
  for (const suffix of ["", "-wal", "-shm"]) {
    await chown(databasePath() + suffix, config.storageUid, config.storageGid).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

const worker = new Worker<SliceJobData>(SLICE_QUEUE, processJob, {
  concurrency: config.concurrency,
});

worker.on("failed", (job, err) => {
  log.error({ jobId: job.id, err: err.message }, "job errored");
  if (job.attemptsMade < job.maxAttempts) return;
  if (!UUID_RE.test(job.data.sliceResultId) || !UUID_RE.test(job.data.attemptId)) return;
  void failLiveSliceAttempt(
    {
      id: job.data.sliceResultId,
      attemptId: job.data.attemptId,
      fileHash: job.data.fileHash,
      settingsKey: job.data.settingsKey,
    },
    {
      status: "FAILED",
      errorCode: "WORKER_ERROR",
      errorMessage: "The slicer worker stopped unexpectedly",
      progressStage: "failed",
      progressMessage: "Slicing failed",
      progressUpdatedAt: new Date(),
      completedAt: new Date(),
    },
  ).catch((updateErr) => log.error({ jobId: job.id, err: String(updateErr) }, "could not persist worker failure"));
});
worker.on("error", (error) => log.error({ err: String(error) }, "slice queue error"));
log.info({ concurrency: config.concurrency }, "slice worker ready");

// Upload parsing is a separate FIFO with one active job across every worker
// process (globalConcurrency), whatever each process's own concurrency.
const ingestStore = { zrem: async (key: string, member: string) => kv.zRem(key, member) };
const ingestQueue = new Queue<IngestJobData, IngestJobResult>(INGEST_QUEUE);
const ingestWorker = new Worker<IngestJobData, IngestJobResult>(
  INGEST_QUEUE,
  (job) => processIngestJob(job, { store: ingestStore, log }),
  INGEST_WORKER_OPTIONS,
);
ingestWorker.on("failed", (job, error) => {
  log.error({ jobId: job.id, errorType: error.constructor.name }, "ingest job failed");
  // A job failed as stalled never reached processIngestJob, so its finally
  // cleanup did not run. terminalCleanup is idempotent for the normal path.
  void terminalCleanup(job, { store: ingestStore, log }).catch((cleanupError) =>
    log.error({ jobId: job.id, err: String(cleanupError) }, "ingest failed-event cleanup errored"),
  );
});
ingestWorker.on("error", (error) => log.error({ err: String(error) }, "ingest queue error"));
log.info("ingest worker ready");

// --- daily data-retention sweep (repeatable), and the admin's "purge now" ---
const RETENTION_JOB_OPTIONS = { keepCompletedMs: 0, keepFailedCount: 20 } as const;
const maintenanceQueue = new Queue(MAINTENANCE_QUEUE);
const stopRetentionSchedule = repeatEvery(maintenanceQueue, "retention", 24 * 3600 * 1000, "retention", {}, RETENTION_JOB_OPTIONS);
// Adding an id that still exists is a no-op, and a failed startup sweep is kept,
// so clear a finished one or no later boot sweeps.
const priorStartup = await maintenanceQueue.getJob("retention-startup");
if (priorStartup && (priorStartup.state === "failed" || priorStartup.state === "completed")) {
  await maintenanceQueue.remove("retention-startup");
}
await maintenanceQueue.add("retention", {}, { jobId: "retention-startup", ...RETENTION_JOB_OPTIONS });

// Test-slice the owner's uploaded presets before they go live: every slot in
// advanced mode, the shop's own materials' filament slots on any install.
// One at a time; each test slice waits its turn for a slicer identity.
const profileWorker = new Worker<SlicerProfileJobData>(
  SLICER_PROFILE_QUEUE,
  async (job) => {
    if (!UUID_RE.test(job.data.batchId)) throw new Error("Profile job has an invalid batch id");
    await processProfileBatch(job.data.batchId, {
      index: orcaIndex,
      advanced: config.advancedProfiles,
      folderPeers: () => folderPeers(config.profilesFolder),
    });
  },
  { concurrency: 1 },
);

// The profiles folder (OrcaSlicer exports the owner keeps on the server): new
// and changed presets are queued for the same test slice as an upload, and
// slots whose file was taken out go back to the installed preset. A bad folder
// never stops the worker; what's wrong shows in admin → Slicer profiles.
const profileQueue = new Queue<SlicerProfileJobData>(SLICER_PROFILE_QUEUE);
try {
  await syncProfilesFolder({
    root: config.profilesFolder,
    flatten: (kind, raw, peers) => orcaIndex().flattenPreset(kind, raw, peers),
    enqueue: async (batchId) => {
      profileQueue.add("test", { batchId }, { jobId: slicerProfileJobId(batchId) });
    },
    log,
  });
} catch (error) {
  log.error({ err: String(error) }, "could not sync the profiles folder");
}
profileWorker.on("failed", (job, err) => {
  log.error({ jobId: job.id, err: err.message }, "profile test errored");
  if (UUID_RE.test(job.data.batchId)) {
    void markBatchFailed(job.data.batchId, `The test couldn't finish (${err.message}). Upload it again.`).catch(
      (error: unknown) => log.error({ err: String(error) }, "could not record the profile test failure"),
    );
  }
});

// The temp uploads the ingest backlog still owns. The queue is bounded at
// admission (INGEST_MAX_WAITING), so listing it is cheap.
const liveTmpNames = async (): Promise<ReadonlySet<string>> => {
  const jobs = await ingestQueue.getJobs(["active", "waiting"]);
  return new Set(jobs.flatMap((job) => (typeof job.data?.tmpName === "string" ? [job.data.tmpName] : [])));
};

const maintenanceWorker = new Worker(MAINTENANCE_QUEUE, async (job) => {
  const data = job.data as Partial<PurgeJobData> | undefined;
  if (data?.kind === "purge") {
    // Only uploads and finished quotations' files, older than the admin asked;
    // quotation records are never touched by a purge.
    const days = Number(data.olderThanDays);
    const { min, max } = RETENTION_BOUNDS.purgeOlderThanDays;
    if (!Number.isInteger(days) || days < min || days > max) throw new Error("Purge job has an invalid age");
    return runRetention(
      log,
      { uploadRetentionHours: days * 24, fileRetentionDays: days, quotationRetentionDays: null },
      { purgeOnly: true, liveTmpNames },
    );
  }
  const policy = await loadRetentionPolicy(log);
  return policy ? runRetention(log, policy, { liveTmpNames }) : null;
});
maintenanceWorker.on("failed", (_job, err) => log.error({ err: err.message }, "retention job failed"));

// Liveness key for the container healthcheck and the web's "processor online".
const beat = () => {
  try {
    kv.kvSet(WORKER_HEARTBEAT_KEY, String(Date.now()), { ttlMs: 30_000 });
  } catch {
    // a missed beat; the next one is 10 s away
  }
};
beat();
const beatTimer = setInterval(beat, 10_000);
// Expired cache/limit rows and finished jobs past their retention.
const sweepTimer = setInterval(() => {
  try {
    kv.sweepExpired();
  } catch (error) {
    log.warn({ err: String(error) }, "kv sweep failed");
  }
  try {
    sweepJobs();
  } catch (error) {
    log.warn({ err: String(error) }, "job sweep failed");
  }
}, 60_000);

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(beatTimer);
  clearInterval(sweepTimer);
  stopRetentionSchedule();
  // Stop every consumer together so one long slice cannot leave another queue
  // accepting fresh work during shutdown.
  await Promise.all([worker.close(), ingestWorker.close(), maintenanceWorker.close(), profileWorker.close()]);
  closeDatabase();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
