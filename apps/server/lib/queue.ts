import { Queue } from "@print/db";
import {
  INGEST_JOB_RETENTION_SECONDS,
  INGEST_QUEUE,
  MAINTENANCE_QUEUE,
  SLICER_PROFILE_QUEUE,
  SLICE_QUEUE,
  type IngestJobData,
  type IngestJobResult,
  type PurgeJobData,
  type SliceJobData,
  type SlicerProfileJobData,
} from "@print/shared";

/** Producer-side handles to the worker's queues (jobs table in SQLite). They
 *  hold no connection of their own, so creating them is free; the getters are
 *  kept so callers and test mocks stay unchanged. */
const ingestQueue = new Queue<IngestJobData, IngestJobResult>(INGEST_QUEUE, {
  attempts: 1,
  keepCompletedMs: INGEST_JOB_RETENTION_SECONDS * 1000,
  keepCompletedCount: 500,
  keepFailedMs: INGEST_JOB_RETENTION_SECONDS * 1000,
  keepFailedCount: 500,
});

const sliceQueue = new Queue<SliceJobData>(SLICE_QUEUE, {
  attempts: 2,
  backoffMs: 4000,
  keepCompletedCount: 500,
  keepFailedCount: 500,
});

/** Advanced mode: test slices of the owner's uploaded presets. One attempt —
 *  a failed test is shown to the owner, who uploads again. */
const slicerProfileQueue = new Queue<SlicerProfileJobData>(SLICER_PROFILE_QUEUE, {
  attempts: 1,
  keepCompletedCount: 100,
  keepFailedCount: 100,
});

/** The worker's maintenance queue: the admin's "purge now". */
const maintenanceQueue = new Queue<PurgeJobData>(MAINTENANCE_QUEUE, {
  attempts: 1,
  keepCompletedMs: 0,
  keepFailedCount: 20,
});

export function getIngestQueue(): Queue<IngestJobData, IngestJobResult> {
  return ingestQueue;
}

export function getSliceQueue(): Queue<SliceJobData> {
  return sliceQueue;
}

export function getSlicerProfileQueue(): Queue<SlicerProfileJobData> {
  return slicerProfileQueue;
}

export function getMaintenanceQueue(): Queue<PurgeJobData> {
  return maintenanceQueue;
}
