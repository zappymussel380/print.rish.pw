-- SQLite schema, equivalent to the Postgres/Prisma schema as of migration
-- 20261025120000_material_tpu, plus the tables that replace Redis/BullMQ.
--
-- Conventions (see packages/db/src/sqlite.ts, which converts on the way in/out):
--   * ids are TEXT UUIDs; enums are TEXT with a CHECK
--   * timestamps are INTEGER epoch milliseconds (UTC)
--   * JSON columns are TEXT holding JSON
--   * Decimal(10,3) / Decimal(12,1) columns are REAL

CREATE TABLE "UploadedModel" (
  "id"            TEXT PRIMARY KEY NOT NULL,
  "sessionId"     TEXT NOT NULL,
  "originalName"  TEXT NOT NULL,
  "storedPath"    TEXT NOT NULL,
  "fileHash"      TEXT NOT NULL CHECK (length("fileHash") = 64),
  "sizeBytes"     INTEGER NOT NULL,
  "format"        TEXT NOT NULL,
  "sourceFormat"  TEXT,
  "bboxXMm"       REAL,
  "bboxYMm"       REAL,
  "bboxZMm"       REAL,
  "volumeCm3"     REAL,
  "partCount"     INTEGER,
  "thumbPath"     TEXT,
  "defaultConfig" TEXT,
  "sourceConfig"  TEXT,
  "lockedConfig"  TEXT,
  "submittedAt"   INTEGER,
  "createdAt"     INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
) STRICT;
CREATE INDEX "UploadedModel_fileHash_idx" ON "UploadedModel" ("fileHash");
CREATE INDEX "UploadedModel_sessionId_idx" ON "UploadedModel" ("sessionId");
CREATE INDEX "UploadedModel_createdAt_idx" ON "UploadedModel" ("createdAt");

CREATE TABLE "SliceResult" (
  "id"                TEXT PRIMARY KEY NOT NULL,
  "attemptId"         TEXT NOT NULL,
  "fileHash"          TEXT NOT NULL CHECK (length("fileHash") = 64),
  "settingsKey"       TEXT NOT NULL,
  "settingsJson"      TEXT NOT NULL,
  "status"            TEXT NOT NULL DEFAULT 'QUEUED'
                      CHECK ("status" IN ('QUEUED', 'RUNNING', 'DONE', 'FAILED')),
  "progressPct"       INTEGER NOT NULL DEFAULT 0,
  "progressStage"     TEXT NOT NULL DEFAULT 'queued',
  "progressMessage"   TEXT NOT NULL DEFAULT 'Waiting for a slicer',
  "progressUpdatedAt" INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  "filamentGrams"     REAL,
  "filamentMm"        REAL,
  "printSeconds"      INTEGER,
  "supportGrams"      REAL,
  "slicerVersion"     TEXT NOT NULL,
  "rawMeta"           TEXT,
  "errorCode"         TEXT,
  "errorMessage"      TEXT,
  "createdAt"         INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  "completedAt"       INTEGER
) STRICT;
CREATE UNIQUE INDEX "SliceResult_fileHash_settingsKey_key" ON "SliceResult" ("fileHash", "settingsKey");
CREATE INDEX "SliceResult_status_idx" ON "SliceResult" ("status");

CREATE TABLE "Quotation" (
  "id"                   TEXT PRIMARY KEY NOT NULL,
  "number"               TEXT NOT NULL,
  "status"               TEXT NOT NULL DEFAULT 'PENDING'
                         CHECK ("status" IN ('PENDING', 'QUOTED', 'APPROVED', 'PRINTING', 'COMPLETED', 'DELIVERED', 'CANCELLED')),
  "customerName"         TEXT NOT NULL,
  "customerEmail"        TEXT NOT NULL,
  "customerPhone"        TEXT NOT NULL,
  "customerCity"         TEXT NOT NULL,
  "notes"                TEXT NOT NULL DEFAULT '',
  "setupFeePaise"        INTEGER NOT NULL,
  "totalPaise"           INTEGER NOT NULL,
  "shippingPaise"        INTEGER NOT NULL DEFAULT 0,
  "shippingPincode"      TEXT,
  "taxPaise"             INTEGER NOT NULL DEFAULT 0,
  "roundOffPaise"        INTEGER NOT NULL DEFAULT 0,
  "taxRateBp"            INTEGER,
  "taxHsn"               TEXT,
  "taxGstin"             TEXT,
  "pricingSnapshot"      TEXT NOT NULL,
  "pdfPath"              TEXT,
  "accessToken"          TEXT NOT NULL,
  "accessTokenExpiresAt" INTEGER NOT NULL,
  "estimatedCompletion"  INTEGER,
  "createdAt"            INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  "updatedAt"            INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
) STRICT;
CREATE UNIQUE INDEX "Quotation_number_key" ON "Quotation" ("number");
CREATE UNIQUE INDEX "Quotation_accessToken_key" ON "Quotation" ("accessToken");
CREATE INDEX "Quotation_status_idx" ON "Quotation" ("status");
CREATE INDEX "Quotation_createdAt_idx" ON "Quotation" ("createdAt");
CREATE INDEX "Quotation_customerEmail_idx" ON "Quotation" ("customerEmail");

CREATE TABLE "QuotationItem" (
  "id"               TEXT PRIMARY KEY NOT NULL,
  "quotationId"      TEXT NOT NULL REFERENCES "Quotation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "modelId"          TEXT NOT NULL REFERENCES "UploadedModel" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sliceResultId"    TEXT NOT NULL REFERENCES "SliceResult" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "material"         TEXT NOT NULL CHECK ("material" IN (
                       'PLA', 'PLA_AESTHETIC', 'PLA_CF', 'PETG', 'PETG_PREMIUM', 'ABS', 'ASA', 'TPU',
                       'OTHER_1', 'OTHER_2', 'OTHER_3', 'OTHER_4')),
  "colour"           TEXT NOT NULL,
  "colourName"       TEXT,
  "materialName"     TEXT,
  "layerHeightUm"    INTEGER NOT NULL,
  "infillPct"        INTEGER NOT NULL,
  "supports"         TEXT NOT NULL CHECK ("supports" IN ('AUTO', 'OFF', 'ALWAYS')),
  "quantity"         INTEGER NOT NULL,
  "unitGrams"        REAL NOT NULL,
  "unitPrintSeconds" INTEGER NOT NULL,
  "materialPaise"    INTEGER NOT NULL,
  "electricityPaise" INTEGER NOT NULL,
  "maintenancePaise" INTEGER NOT NULL,
  "subtotalPaise"    INTEGER NOT NULL
) STRICT;
CREATE INDEX "QuotationItem_quotationId_idx" ON "QuotationItem" ("quotationId");
CREATE INDEX "QuotationItem_modelId_idx" ON "QuotationItem" ("modelId");
CREATE INDEX "QuotationItem_sliceResultId_idx" ON "QuotationItem" ("sliceResultId");

CREATE TABLE "StatusHistory" (
  "id"          TEXT PRIMARY KEY NOT NULL,
  "quotationId" TEXT NOT NULL REFERENCES "Quotation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "fromStatus"  TEXT CHECK ("fromStatus" IN ('PENDING', 'QUOTED', 'APPROVED', 'PRINTING', 'COMPLETED', 'DELIVERED', 'CANCELLED')),
  "toStatus"    TEXT NOT NULL CHECK ("toStatus" IN ('PENDING', 'QUOTED', 'APPROVED', 'PRINTING', 'COMPLETED', 'DELIVERED', 'CANCELLED')),
  "note"        TEXT NOT NULL DEFAULT '',
  "createdAt"   INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
) STRICT;
CREATE INDEX "StatusHistory_quotationId_idx" ON "StatusHistory" ("quotationId");

CREATE TABLE "QuotationCounter" (
  "year"    INTEGER PRIMARY KEY NOT NULL,
  "counter" INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE "AppSetting" (
  "key"       TEXT PRIMARY KEY NOT NULL,
  "value"     TEXT NOT NULL,
  "updatedAt" INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
) STRICT;

CREATE TABLE "SlicerProfileUpload" (
  "id"           TEXT PRIMARY KEY NOT NULL,
  "batchId"      TEXT NOT NULL,
  "slot"         TEXT,
  "originalName" TEXT NOT NULL,
  "presetName"   TEXT NOT NULL,
  "raw"          TEXT NOT NULL,
  "flattened"    TEXT,
  "meta"         TEXT,
  "status"       TEXT NOT NULL DEFAULT 'PENDING'
                 CHECK ("status" IN ('PENDING', 'TESTING', 'ACTIVE', 'FAILED', 'SKIPPED', 'RETIRED')),
  "error"        TEXT,
  "testGrams"    REAL,
  "createdAt"    INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  "checkedAt"    INTEGER
) STRICT;
CREATE INDEX "SlicerProfileUpload_status_slot_idx" ON "SlicerProfileUpload" ("status", "slot");
CREATE INDEX "SlicerProfileUpload_batchId_idx" ON "SlicerProfileUpload" ("batchId");

-- ---------------------------------------------------------------------------
-- Job queue (replaces BullMQ). One row per job; (queue, id) is the caller's
-- job id, so re-adding an existing id is a no-op exactly like BullMQ's jobId.
CREATE TABLE "jobs" (
  "queue"        TEXT NOT NULL,
  "id"           TEXT NOT NULL,
  "name"         TEXT NOT NULL,
  "data"         TEXT NOT NULL,
  "state"        TEXT NOT NULL DEFAULT 'waiting'
                 CHECK ("state" IN ('waiting', 'active', 'completed', 'failed')),
  "attemptsMade" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts"  INTEGER NOT NULL DEFAULT 1,
  "backoffMs"    INTEGER NOT NULL DEFAULT 0,
  "stalledCount" INTEGER NOT NULL DEFAULT 0,
  -- {"keepCompletedMs","keepFailedMs","keepCompletedCount","keepFailedCount"}
  "opts"         TEXT NOT NULL DEFAULT '{}',
  "runAt"        INTEGER NOT NULL,
  "lockedBy"     TEXT,
  "lockedUntil"  INTEGER,
  "returnValue"  TEXT,
  "failedReason" TEXT,
  "createdAt"    INTEGER NOT NULL,
  "finishedAt"   INTEGER,
  "removeAt"     INTEGER,
  PRIMARY KEY ("queue", "id")
) STRICT; -- a rowid table: rowid is insertion order, FIFO's tie-break within a millisecond
CREATE INDEX "jobs_claim_idx" ON "jobs" ("queue", "state", "runAt", "createdAt");
CREATE INDEX "jobs_lease_idx" ON "jobs" ("state", "lockedUntil");
CREATE INDEX "jobs_remove_idx" ON "jobs" ("removeAt") WHERE "removeAt" IS NOT NULL;

-- Short-lived keys (replaces Redis strings/counters): locks, caches, counters,
-- the worker heartbeat. "expiresAt" NULL = no expiry; expired rows are ignored
-- by every reader and swept periodically.
CREATE TABLE "kv" (
  "key"       TEXT PRIMARY KEY NOT NULL,
  "val"       TEXT NOT NULL,
  "expiresAt" INTEGER
) STRICT, WITHOUT ROWID;
CREATE INDEX "kv_expiresAt_idx" ON "kv" ("expiresAt") WHERE "expiresAt" IS NOT NULL;

-- Scored members per key (replaces Redis sorted sets): sliding-window rate
-- limits, storage reservations, ingest admission markers.
CREATE TABLE "kv_zset" (
  "key"       TEXT NOT NULL,
  "member"    TEXT NOT NULL,
  "score"     REAL NOT NULL,
  "expiresAt" INTEGER,
  PRIMARY KEY ("key", "member")
) STRICT, WITHOUT ROWID;
CREATE INDEX "kv_zset_score_idx" ON "kv_zset" ("key", "score");
CREATE INDEX "kv_zset_expiresAt_idx" ON "kv_zset" ("expiresAt") WHERE "expiresAt" IS NOT NULL;
