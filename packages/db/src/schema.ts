/**
 * Row types: what a `SELECT *` on each table returns through ./db.ts.
 * Hand-written to mirror migrations/*.sql; field names and row shapes are the
 * ones the Prisma models had, so callers keep working with `Quotation`,
 * `SliceResult`, … exactly as before.
 *
 * JSON columns are written with `json()` (a JSON string) and read back parsed;
 * dates are written as Date and read as Date (see ./sqlite.ts).
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A JSON column, as read (parsed). Written with `json(value)`. */
type Json<T = JsonValue> = T;
type NullableJson<T = JsonValue> = T | null;
type CreatedAt = Date;
type Timestamp = Date;
type NullableTimestamp = Date | null;

export const MATERIAL_IDS = [
  "PLA",
  "PLA_AESTHETIC",
  "PLA_CF",
  "PETG",
  "PETG_PREMIUM",
  "ABS",
  "ASA",
  "TPU",
  "OTHER_1",
  "OTHER_2",
  "OTHER_3",
  "OTHER_4",
] as const;
export type MaterialId = (typeof MATERIAL_IDS)[number];
/** Enum-like value maps, matching what `@prisma/client` exported. */
export const MaterialId = Object.fromEntries(MATERIAL_IDS.map((id) => [id, id])) as { [K in MaterialId]: K };

export const SUPPORT_MODES = ["AUTO", "OFF", "ALWAYS"] as const;
export type SupportMode = (typeof SUPPORT_MODES)[number];
export const SupportMode = Object.fromEntries(SUPPORT_MODES.map((id) => [id, id])) as { [K in SupportMode]: K };

export const QUOTATION_STATUSES = [
  "PENDING",
  "QUOTED",
  "APPROVED",
  "PRINTING",
  "COMPLETED",
  "DELIVERED",
  "CANCELLED",
] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];
export const QuotationStatus = Object.fromEntries(QUOTATION_STATUSES.map((id) => [id, id])) as {
  [K in QuotationStatus]: K;
};

export const SLICE_STATUSES = ["QUEUED", "RUNNING", "DONE", "FAILED"] as const;
export type SliceStatus = (typeof SLICE_STATUSES)[number];
export const SliceStatus = Object.fromEntries(SLICE_STATUSES.map((id) => [id, id])) as { [K in SliceStatus]: K };

export const SLICER_PROFILE_STATUSES = ["PENDING", "TESTING", "ACTIVE", "FAILED", "SKIPPED", "RETIRED"] as const;
export type SlicerProfileStatus = (typeof SLICER_PROFILE_STATUSES)[number];
export const SlicerProfileStatus = Object.fromEntries(SLICER_PROFILE_STATUSES.map((id) => [id, id])) as {
  [K in SlicerProfileStatus]: K;
};

export interface UploadedModelTable {
  id: string;
  sessionId: string;
  originalName: string;
  storedPath: string;
  fileHash: string;
  sizeBytes: number;
  format: string;
  sourceFormat: string | null;
  bboxXMm: number | null;
  bboxYMm: number | null;
  bboxZMm: number | null;
  volumeCm3: number | null;
  partCount: number | null;
  thumbPath: string | null;
  defaultConfig: NullableJson;
  sourceConfig: NullableJson;
  lockedConfig: NullableJson;
  submittedAt: NullableTimestamp;
  createdAt: CreatedAt;
}

export interface SliceResultTable {
  id: string;
  attemptId: string;
  fileHash: string;
  settingsKey: string;
  settingsJson: Json;
  status: SliceStatus;
  progressPct: number;
  progressStage: string;
  progressMessage: string;
  progressUpdatedAt: CreatedAt;
  filamentGrams: number | null;
  filamentMm: number | null;
  printSeconds: number | null;
  supportGrams: number | null;
  slicerVersion: string;
  rawMeta: NullableJson;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: CreatedAt;
  completedAt: NullableTimestamp;
}

export interface QuotationTable {
  id: string;
  number: string;
  status: QuotationStatus;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerCity: string;
  notes: string;
  setupFeePaise: number;
  totalPaise: number;
  shippingPaise: number;
  shippingPincode: string | null;
  taxPaise: number;
  roundOffPaise: number;
  taxRateBp: number | null;
  taxHsn: string | null;
  taxGstin: string | null;
  pricingSnapshot: Json;
  pdfPath: string | null;
  accessToken: string;
  accessTokenExpiresAt: Timestamp;
  estimatedCompletion: NullableTimestamp;
  createdAt: CreatedAt;
  updatedAt: CreatedAt;
}

export interface QuotationItemTable {
  id: string;
  quotationId: string;
  modelId: string;
  sliceResultId: string;
  material: MaterialId;
  colour: string;
  colourName: string | null;
  materialName: string | null;
  layerHeightUm: number;
  infillPct: number;
  supports: SupportMode;
  quantity: number;
  unitGrams: number;
  unitPrintSeconds: number;
  materialPaise: number;
  electricityPaise: number;
  maintenancePaise: number;
  subtotalPaise: number;
}

export interface StatusHistoryTable {
  id: string;
  quotationId: string;
  fromStatus: QuotationStatus | null;
  toStatus: QuotationStatus;
  note: string;
  createdAt: CreatedAt;
}

export interface QuotationCounterTable {
  year: number;
  counter: number;
}

export interface AppSettingTable {
  key: string;
  value: Json;
  updatedAt: CreatedAt;
}

export interface SlicerProfileUploadTable {
  id: string;
  batchId: string;
  slot: string | null;
  originalName: string;
  presetName: string;
  raw: Json;
  flattened: NullableJson;
  meta: NullableJson;
  status: SlicerProfileStatus;
  error: string | null;
  testGrams: number | null;
  createdAt: CreatedAt;
  checkedAt: NullableTimestamp;
  /** "folder": synced from the read-only profiles folder; "upload" otherwise. */
  source: "upload" | "folder";
  /** A folder preset's path, SHA-256 and preset name. */
  sourceKey: string | null;
}

export type JobState = "waiting" | "active" | "completed" | "failed";

/** How long finished jobs are kept (BullMQ's removeOnComplete/removeOnFail).
 *  Omitted = keep forever; 0 = remove at once. */
export interface JobRetention {
  keepCompletedMs?: number;
  keepFailedMs?: number;
  keepCompletedCount?: number;
  keepFailedCount?: number;
}

export interface JobsTable {
  queue: string;
  id: string;
  name: string;
  data: Json;
  state: JobState;
  attemptsMade: number;
  maxAttempts: number;
  backoffMs: number;
  stalledCount: number;
  opts: JobRetention;
  runAt: number;
  lockedBy: string | null;
  lockedUntil: number | null;
  returnValue: NullableJson;
  failedReason: string | null;
  createdAt: Timestamp;
  finishedAt: number | null;
  removeAt: number | null;
}

export interface KvTable {
  key: string;
  val: string;
  expiresAt: number | null;
}

export interface KvZsetTable {
  key: string;
  member: string;
  score: number;
  expiresAt: number | null;
}

export interface SchemaMigrationsTable {
  name: string;
  checksum: string;
  appliedAt: number;
}

export type UploadedModel = UploadedModelTable;
export type SliceResult = SliceResultTable;
export type Quotation = QuotationTable;
export type QuotationItem = QuotationItemTable;
export type StatusHistory = StatusHistoryTable;
export type AppSetting = AppSettingTable;
export type SlicerProfileUpload = SlicerProfileUploadTable;
export type Job = JobsTable;
