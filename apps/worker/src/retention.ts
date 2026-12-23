import { lstat, opendir, rm as removeTree, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Logger } from "@print/shared/logger";
import { all, findModel, get, getSettingRow, modelNotQuoted, run, sql, type UploadedModel } from "@print/db";

const TERMINAL = ["COMPLETED", "DELIVERED", "CANCELLED"] as const;

/** A page of finished quotations last changed before `cutoff`, by id, each
 *  with the model ids of its items. */
async function terminalQuotationsPage(cutoff: Date, afterId: string | undefined, take: number) {
  const quotations = all<{ id: string; number: string }>(sql`
    SELECT "id", "number" FROM "Quotation"
    WHERE "status" IN ${sql.in(TERMINAL)} AND "updatedAt" < ${cutoff}
      ${afterId ? sql`AND "id" > ${afterId}` : sql.empty}
    ORDER BY "id" ASC LIMIT ${take}`);
  if (quotations.length === 0) return [];
  const items = all<{ quotationId: string; modelId: string }>(
    sql`SELECT "quotationId", "modelId" FROM "QuotationItem" WHERE "quotationId" IN ${sql.in(quotations.map((q) => q.id))}`,
  );
  return quotations.map((q) => ({ ...q, items: items.filter((i) => i.quotationId === q.id) }));
}
import { UUID_PATTERN, UUID_RE, normalizeRetention, toRetentionPolicy, type RetentionPolicy, type RetentionSettings } from "@print/shared";
import { config } from "./config.js";

async function rm(path: string | null | undefined): Promise<void> {
  if (!path) return;
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

const UUID_FILE_RE = new RegExp(`^${UUID_PATTERN}\\.(?:stl|3mf|obj|amf|step)$`, "i");
const UUID_THUMB_RE = new RegExp(`^${UUID_PATTERN}\\.png$`, "i");
// Any shop initials: numbers issued under an earlier prefix stay collectable.
const PDF_RE = /^[A-Z]{2,5}-\d{4}-\d{4,}\.pdf$/;
const ORPHAN_GRACE_MS = 2 * 60 * 60 * 1000;
const FORMATS = new Set(["stl", "3mf", "obj", "amf"]);

// Ids are checked before they become a path: a restored database is only
// checked for its shape, and this runs as root.
function expectedModelPath(model: { id: string; format: string }): string | null {
  return UUID_RE.test(model.id) && FORMATS.has(model.format)
    ? resolve(config.uploadDir, `${model.id}.${model.format}`)
    : null;
}

function expectedThumbPath(modelId: string): string | null {
  return UUID_RE.test(modelId) ? resolve(config.uploadDir, "thumbs", `${modelId}.png`) : null;
}

/** Original CAD file retained beside a converted model (STEP only today). */
function expectedSourcePath(model: { id: string; sourceFormat?: string | null }): string | null {
  return UUID_RE.test(model.id) && model.sourceFormat === "step"
    ? resolve(config.uploadDir, `${model.id}.step`)
    : null;
}

function expectedPdfPath(quotationNumber: string): string | null {
  const filename = `${quotationNumber}.pdf`;
  return PDF_RE.test(filename) ? resolve(config.pdfDir, filename) : null;
}

async function cleanOrphanFiles(
  directory: string,
  namePattern: RegExp,
  cutoff: number,
  resolveKeep: (candidates: { name: string; path: string }[]) => Promise<Set<string>>,
): Promise<number> {
  let removed = 0;
  let batch: { name: string; path: string }[] = [];

  const flush = async () => {
    if (batch.length === 0) return;
    const candidates = batch;
    batch = [];
    const keep = await resolveKeep(candidates);
    for (const candidate of candidates) {
      if (keep.has(candidate.path)) continue;
      try {
        await unlink(candidate.path);
        removed += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  };

  let dir;
  try {
    dir = await opendir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  for await (const entry of dir) {
    if (!namePattern.test(entry.name)) continue;
    const path = resolve(directory, entry.name);
    try {
      const info = await lstat(path);
      if (info.mtimeMs >= cutoff) continue;
      batch.push({ name: entry.name, path });
      if (batch.length >= 500) await flush();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  await flush();
  return removed;
}

async function reconcileOrphans(
  now: number,
  log: Logger,
  liveTmpNames?: () => Promise<ReadonlySet<string>>,
): Promise<number> {
  const cutoff = now - ORPHAN_GRACE_MS;
  let removed = 0;
  removed += await cleanOrphanFiles(
    resolve(config.uploadDir),
    UUID_FILE_RE,
    cutoff,
    async (candidates) => {
      const ids = candidates.map((candidate) => candidate.name.slice(0, 36));
      const models = all<Pick<UploadedModel, "id" | "format" | "sourceFormat" | "storedPath">>(
        sql`SELECT "id", "format", "sourceFormat", "storedPath" FROM "UploadedModel" WHERE "id" IN ${sql.in(ids)}`,
      );
      const keep = new Set<string>();
      for (const model of models) {
        const expected = expectedModelPath(model);
        if (!expected || !model.storedPath || resolve(model.storedPath) !== expected) continue;
        keep.add(expected);
        // A retained CAD source lives exactly as long as its stored mesh.
        const source = expectedSourcePath(model);
        if (source) keep.add(source);
      }
      return keep;
    },
  );
  removed += await cleanOrphanFiles(
    resolve(config.uploadDir, "thumbs"),
    UUID_THUMB_RE,
    cutoff,
    async (candidates) => {
      const ids = candidates.map((candidate) => candidate.name.slice(0, 36));
      const models = all<Pick<UploadedModel, "id" | "thumbPath">>(
        sql`SELECT "id", "thumbPath" FROM "UploadedModel" WHERE "id" IN ${sql.in(ids)}`,
      );
      const keep = new Set<string>();
      for (const model of models) {
        const expected = expectedThumbPath(model.id);
        if (expected && model.thumbPath && resolve(model.thumbPath) === expected) keep.add(expected);
      }
      return keep;
    },
  );
  removed += await cleanOrphanFiles(
    resolve(config.pdfDir),
    PDF_RE,
    cutoff,
    async (candidates) => {
      const numbers = candidates.map((candidate) => candidate.name.slice(0, -4));
      const quotations = all<{ number: string; pdfPath: string | null }>(
        sql`SELECT "number", "pdfPath" FROM "Quotation" WHERE "number" IN ${sql.in(numbers)}`,
      );
      return new Set(
        quotations
          .filter(
            (quotation) =>
              quotation.pdfPath &&
              resolve(quotation.pdfPath) === resolve(config.pdfDir, `${quotation.number}.pdf`),
          )
          .map((quotation) => resolve(config.pdfDir, `${quotation.number}.pdf`)),
      );
    },
  );

  // Temp files have no DB row by design. An accepted ingest ticket owns its
  // file until terminal worker cleanup; the bounded FIFO normally transits far
  // inside this two-hour grace, while producer/worker crash leftovers age out.
  // But after a worker outage longer than the grace, the backlog is still
  // queued when the startup sweep runs — so a file a live job still names is
  // never an orphan, whatever its age. Read before listing: a file created
  // after this is younger than the cutoff anyway.
  let owned: ReadonlySet<string> = new Set();
  if (liveTmpNames) {
    try {
      owned = await liveTmpNames();
    } catch (err) {
      log.warn({ err: String(err) }, "can't see the upload queue; leaving temp uploads for the next sweep");
      return removed;
    }
  }
  const tmpDir = resolve(config.uploadDir, "tmp");
  try {
    const dir = await opendir(tmpDir);
    for await (const entry of dir) {
      const path = join(tmpDir, entry.name);
      try {
        if (owned.has(entry.name)) continue;
        if ((await lstat(path)).mtimeMs >= cutoff) continue;
        await removeTree(path, { recursive: true, force: true });
        removed += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return removed;
}

/** The environment's policy: what applies until admin → Settings → File
 *  clean-up is saved. */
export function envRetentionPolicy(): RetentionPolicy {
  return {
    uploadRetentionHours: config.uploadRetentionHours,
    fileRetentionDays: config.fileRetentionDays,
    quotationRetentionDays: config.quotationRetentionDays,
  };
}

/** The policy to sweep with: the owner's saved one, else the environment's.
 *  Null when the saved one can't be read — the caller then skips the sweep
 *  rather than delete on a guess. */
export async function loadRetentionPolicy(log: Logger): Promise<RetentionPolicy | null> {
  const env = envRetentionPolicy();
  try {
    const row = await getSettingRow("retention");
    const fallback: RetentionSettings = {
      uploadRetentionDays: Math.max(1, Math.round(env.uploadRetentionHours / 24)),
      fileRetentionDays: env.fileRetentionDays,
      quotationRetentionDays: env.quotationRetentionDays,
    };
    const saved = normalizeRetention(row?.value ?? null, fallback);
    return saved ? toRetentionPolicy(saved) : env;
  } catch (err) {
    log.warn({ err: String(err) }, "retention settings unreadable; skipping this sweep");
    return null;
  }
}

export interface RetentionReport {
  staleUploads: number;
  purgedFiles: number;
  deletedQuotations: number;
  deletedQuotationModels: number;
  orphanFiles: number;
}

/**
 * Data-retention sweep (runs daily, and when the admin asks to purge):
 *  1. Delete uploads that were never attached to a quotation once they exceed
 *     the upload retention — files, thumbnails and DB rows.
 *  2. Remove the model files of quotations in a terminal state older than the
 *     file retention, keeping the DB rows and PDFs for the record.
 *  3. Delete terminal quotations and their customer data once they exceed the
 *     quotation retention (never when it's null, or on a purge), then remove
 *     their unreferenced storage.
 */
export async function runRetention(
  log: Logger,
  policy: RetentionPolicy,
  opts: {
    purgeOnly?: boolean;
    /** Temp upload names still owned by a queued or running ingest job. */
    liveTmpNames?: () => Promise<ReadonlySet<string>>;
  } = {},
): Promise<RetentionReport> {
  const now = Date.now();

  const uploadCutoff = new Date(now - policy.uploadRetentionHours * 3600_000);
  let deletedUploads = 0;
  let afterUploadId: string | undefined;
  while (true) {
    const staleUploads = all<UploadedModel>(sql`
      SELECT * FROM "UploadedModel"
      WHERE "createdAt" < ${uploadCutoff} AND ${modelNotQuoted}
        ${afterUploadId ? sql`AND "id" > ${afterUploadId}` : sql.empty}
      ORDER BY "id" ASC LIMIT 250`);
    if (staleUploads.length === 0) break;
    afterUploadId = staleUploads.at(-1)!.id;
    for (const model of staleUploads) {
      // Atomically re-check that checkout has not attached the model since the
      // snapshot above. Delete the row first, then unlink only after we own it.
      const deleted = run(
        sql`DELETE FROM "UploadedModel" WHERE "id" = ${model.id} AND "createdAt" < ${uploadCutoff} AND ${modelNotQuoted}`,
      );
      if (deleted.changes === 0) continue;
      try {
        await rm(expectedModelPath(model));
        await rm(expectedSourcePath(model));
        await rm(expectedThumbPath(model.id));
      } catch (err) {
        log.error(
          { modelId: model.id, err: String(err) },
          "stale upload cleanup failed; orphan reconciliation will retry",
        );
      }
      deletedUploads += 1;
    }
  }

  const fileCutoff = new Date(now - policy.fileRetentionDays * 86_400_000);
  let purgedFiles = 0;
  let afterQuotationId: string | undefined;
  while (true) {
    const terminal = await terminalQuotationsPage(fileCutoff, afterQuotationId, 200);
    if (terminal.length === 0) break;
    afterQuotationId = terminal.at(-1)!.id;
    const modelIds = new Set<string>();
    for (const quotation of terminal) {
      for (const item of quotation.items) modelIds.add(item.modelId);
    }

    for (const modelId of modelIds) {
      const model = await findModel(modelId);
      if (!model?.storedPath) continue;

      // Legacy data may share a model across quotations. Retain it while any
      // reference is non-terminal or still inside its retention period.
      const liveReference = sql`
        SELECT 1 FROM "QuotationItem" AS i JOIN "Quotation" AS q ON q."id" = i."quotationId"
        WHERE i."modelId" = ${modelId} AND (q."status" NOT IN ${sql.in(TERMINAL)} OR q."updatedAt" >= ${fileCutoff})`;
      if (get(liveReference)) continue;

      // The admin API never reopens a terminal status. Reassert all
      // references and their age in the same statement that clears paths
      // (no reference that is live or recent).
      const cleared = run(sql`
        UPDATE "UploadedModel" SET "storedPath" = '', "thumbPath" = NULL
        WHERE "id" = ${modelId} AND NOT EXISTS (${liveReference})`);
      if (cleared.changes === 0) continue;
      try {
        await rm(expectedModelPath(model));
        await rm(expectedSourcePath(model));
        await rm(expectedThumbPath(model.id));
      } catch (err) {
        log.error(
          { modelId, err: String(err) },
          "retained model cleanup failed; orphan reconciliation will retry",
        );
      }
      purgedFiles += 1;
    }
  }

  // Kept for good, or a purge (which never deletes quotations): no stage 3.
  const quotationDays = opts.purgeOnly ? null : policy.quotationRetentionDays;
  const quotationCutoff = new Date(now - (quotationDays ?? 0) * 86_400_000);
  let deletedQuotations = 0;
  let deletedQuotationModels = 0;
  let afterExpiredQuotationId: string | undefined;
  while (quotationDays !== null) {
    const expired = await terminalQuotationsPage(quotationCutoff, afterExpiredQuotationId, 200);
    if (expired.length === 0) break;
    afterExpiredQuotationId = expired.at(-1)!.id;

    for (const quotation of expired) {
      const modelIds = [...new Set(quotation.items.map((item) => item.modelId))];

      // Reassert the terminal state and age while claiming the destructive
      // action. A concurrent manual delete wins with count=0; no files are
      // touched unless this sweep deleted the quotation row and its cascades.
      const deletedQuotation = run(sql`
        DELETE FROM "Quotation"
        WHERE "id" = ${quotation.id} AND "status" IN ${sql.in(TERMINAL)} AND "updatedAt" < ${quotationCutoff}`);
      if (deletedQuotation.changes === 0) continue;
      deletedQuotations += 1;

      try {
        await rm(expectedPdfPath(quotation.number));
      } catch (err) {
        log.error(
          { quotationId: quotation.id, err: String(err) },
          "expired quotation PDF cleanup failed; orphan reconciliation will retry",
        );
      }

      for (const modelId of modelIds) {
        const model = await findModel(modelId);
        if (!model) continue;

        // A model shared with another quotation remains durable. Claim the
        // orphan atomically before unlinking so a concurrent attachment wins.
        const deletedModel = run(sql`DELETE FROM "UploadedModel" WHERE "id" = ${modelId} AND ${modelNotQuoted}`);
        if (deletedModel.changes === 0) continue;
        deletedQuotationModels += 1;
        try {
          await rm(expectedModelPath(model));
          await rm(expectedSourcePath(model));
          await rm(expectedThumbPath(model.id));
        } catch (err) {
          log.error(
            { quotationId: quotation.id, modelId, err: String(err) },
            "expired quotation model cleanup failed; orphan reconciliation will retry",
          );
        }
      }
    }
  }

  const orphanFiles = await reconcileOrphans(now, log, opts.liveTmpNames);

  const report: RetentionReport = {
    staleUploads: deletedUploads,
    purgedFiles,
    deletedQuotations,
    deletedQuotationModels,
    orphanFiles,
  };
  log.info({ ...report, purge: opts.purgeOnly === true, policy }, opts.purgeOnly ? "purge complete" : "retention sweep complete");
  return report;
}
