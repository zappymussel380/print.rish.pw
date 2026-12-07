import { NextResponse, type NextRequest } from "next/server";
import { db, findSessionModel, findSlice, findSliceByKey, isUniqueViolation, json, newId } from "@print/db";
import {
  assertConfigAvailable,
  type SliceJobData,
  sliceArtifactKey,
  sliceJobId,
  sliceSettingsSchema,
} from "@print/shared";
import { getPrinterProfile } from "@/lib/printer";
import { guardMutation, jsonError, readJsonBody } from "@/lib/api-util";
import { getCatalogAvailability } from "@/lib/catalog-availability";
import { normalizeModelConfigLocks } from "@/lib/model-config-locks";
import { getSliceQueue } from "@/lib/queue";
import { RATE_LIMITS } from "@/lib/security";
import { getQuoteSessionId } from "@/lib/session";
import { serializeSlice } from "@/lib/slice-serialize";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Request a slice for a model at given settings. Idempotent:
 *  - cache hit (DONE/FAILED)      → returns the stored result immediately
 *  - already queued/running       → returns current status
 *  - miss                         → creates the cache row + enqueues, returns queued
 * The client then polls GET /api/slices/:sliceId.
 */
export async function POST(request: NextRequest) {
  const guard = await guardMutation(request, "slice", RATE_LIMITS.slice);
  if (guard) return guard;

  const sessionId = await getQuoteSessionId();
  if (!sessionId) return jsonError(401, "NO_SESSION", "No quote session");

  // One modelId + one settings object — anything bigger is abuse.
  const parsedBody = await readJsonBody(request, 4 * 1024);
  if (!parsedBody.ok) return parsedBody.response;
  const payload = parsedBody.value;

  const parsed = sliceSettingsSchema.safeParse((payload as { settings?: unknown })?.settings);
  const modelId = (payload as { modelId?: unknown })?.modelId;
  if (typeof modelId !== "string" || !parsed.success) {
    return jsonError(422, "BAD_REQUEST", "Provide modelId and valid slice settings");
  }
  // Ownership: the model must belong to the caller's session.
  const model = await findSessionModel(modelId, sessionId);
  if (!model) return jsonError(404, "NOT_FOUND", "Model not found in this session");
  const availability = await getCatalogAvailability();
  const settings = normalizeModelConfigLocks(parsed.data, model, availability.layerHeights);

  // Don't spend the worker on a material or layer height that's been turned
  // off. Colour isn't a slice setting, so it isn't checked here.
  const available = assertConfigAvailable(settings, availability);
  if (!available.ok) return jsonError(422, available.code, available.message);

  const key = sliceArtifactKey(model.format as "stl" | "3mf" | "obj" | "amf", settings, (await getPrinterProfile()).id);

  const existing = await findSliceByKey(model.fileHash, key);
  if (existing) {
    // A previously failed slice is retried on explicit re-request.
    if (existing.status !== "FAILED") {
      if (existing.status === "QUEUED" || existing.status === "RUNNING") {
        await enqueue(existing.id, existing.attemptId, model, key, settings, {
          ensureLiveJob: true,
        });
      }
      return NextResponse.json(serializeSlice(existing));
    }
    const attemptId = crypto.randomUUID();
    const progressUpdatedAt = new Date();
    const retry = await db()
      .updateTable("SliceResult")
      .where("id", "=", existing.id)
      .where("attemptId", "=", existing.attemptId)
      .where("status", "=", "FAILED")
      .set({
        attemptId,
        status: "QUEUED",
        progressPct: 0,
        progressStage: "queued",
        progressMessage: "Waiting for a slicer",
        progressUpdatedAt,
        errorCode: null,
        errorMessage: null,
        completedAt: null,
      })
      .executeTakeFirst();
    if (Number(retry.numUpdatedRows) !== 1) {
      const current = await findSlice(existing.id);
      if (!current) {
        return jsonError(409, "SLICE_CHANGED", "Slice state changed; retry the request");
      }
      if (current.status === "QUEUED" || current.status === "RUNNING") {
        await enqueue(current.id, current.attemptId, model, key, settings, {
          ensureLiveJob: true,
        });
      }
      return NextResponse.json(serializeSlice(current));
    }
    // A retry has a fresh generation/job id. The prior queue job may still be
    // leaving its active state, but its worker writes are generation-gated and
    // cannot overwrite this attempt.
    await enqueue(existing.id, attemptId, model, key, settings);
    return NextResponse.json(
      serializeSlice({
        ...existing,
        attemptId,
        status: "QUEUED",
        progressPct: 0,
        progressStage: "queued",
        progressMessage: "Waiting for a slicer",
        progressUpdatedAt,
        errorCode: null,
        errorMessage: null,
      }),
      { status: 202 },
    );
  }

  // Cache miss — create the row, tolerating a concurrent creator via the
  // (fileHash, settingsKey) unique constraint.
  let row;
  try {
    row = await db()
      .insertInto("SliceResult")
      .values({
        id: newId(),
        attemptId: crypto.randomUUID(),
        fileHash: model.fileHash,
        settingsKey: key,
        settingsJson: json(settings),
        status: "QUEUED",
        slicerVersion: "",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  } catch (err) {
    if (isUniqueViolation(err)) {
      const winner = await findSliceByKey(model.fileHash, key);
      if (winner) {
        if (winner.status === "QUEUED" || winner.status === "RUNNING") {
          await enqueue(winner.id, winner.attemptId, model, key, settings, {
            ensureLiveJob: true,
          });
        }
        return NextResponse.json(serializeSlice(winner));
      }
    }
    throw err;
  }

  await enqueue(row.id, row.attemptId, model, key, settings);
  return NextResponse.json(serializeSlice(row), { status: 202 });
}

async function enqueue(
  sliceResultId: string,
  attemptId: string,
  model: { id: string; fileHash: string; storedPath: string; format: string },
  key: string,
  settings: SliceJobData["settings"],
  options: { ensureLiveJob?: boolean } = {},
) {
  const queue = getSliceQueue();
  const jobId = sliceJobId(model.fileHash, key, attemptId);

  if (options.ensureLiveJob) {
    const existingJob = await queue.getJob(jobId);
    if (existingJob && (existingJob.state === "active" || existingJob.state === "waiting")) return;

    // The worker writes the terminal database state before the job row is
    // marked completed. Re-check after observing a non-live (or missing) queue job so a
    // request with a stale RUNNING snapshot cannot remove/requeue completed work.
    const current = await db()
      .selectFrom("SliceResult")
      .select(["status", "attemptId"])
      .where("id", "=", sliceResultId)
      .executeTakeFirst();
    if (
      !current ||
      current.attemptId !== attemptId ||
      (current.status !== "QUEUED" && current.status !== "RUNNING")
    ) {
      return;
    }

    if (existingJob) await queue.remove(jobId).catch(() => {});
  }

  await queue.add(
    "slice",
    {
      sliceResultId,
      attemptId,
      modelId: model.id,
      fileHash: model.fileHash,
      settingsKey: key,
      settings,
    },
    { jobId },
  );
}
