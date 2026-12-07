/**
 * Table types for Kysely. Hand-written to mirror migrations/*.sql; field names
 * and row shapes are the ones the Prisma models had, so callers keep working
 * with `Quotation`, `SliceResult`, … exactly as before.
 *
 * ColumnType<Select, Insert, Update>: JSON columns are written with `json()`
 * (a JSON string) and read back parsed; dates are written as Date and read as
 * Date (see ./sqlite.ts).
 */
import type { ColumnType, Generated, Insertable, Selectable, Updateable } from "kysely";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A JSON column: parsed on read, `json(value)` on write. */
type Json<T = JsonValue> = ColumnType<T, string, string>;
type NullableJson<T = JsonValue> = ColumnType<T | null, string | null | undefined, string | null>;
/** Timestamp column with a database default. */
type CreatedAt = ColumnType<Date, Date | undefined, Date>;
type Timestamp = ColumnType<Date, Date, Date>;
type NullableTimestamp = ColumnType<Date | null, Date | null | undefined, Date | null>;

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
  status: ColumnType<SliceStatus, SliceStatus | undefined, SliceStatus>;
  progressPct: Generated<number>;
  progressStage: Generated<string>;
  progressMessage: Generated<string>;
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
  status: ColumnType<QuotationStatus, QuotationStatus | undefined, QuotationStatus>;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerCity: string;
  notes: Generated<string>;
  setupFeePaise: number;
  totalPaise: number;
  shippingPaise: Generated<number>;
  shippingPincode: string | null;
  taxPaise: Generated<number>;
  roundOffPaise: Generated<number>;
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
  note: Generated<string>;
  createdAt: CreatedAt;
}

export interface QuotationCounterTable {
  year: number;
  counter: Generated<number>;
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
  status: ColumnType<SlicerProfileStatus, SlicerProfileStatus | undefined, SlicerProfileStatus>;
  error: string | null;
  testGrams: number | null;
  createdAt: CreatedAt;
  checkedAt: NullableTimestamp;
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
  state: ColumnType<JobState, JobState | undefined, JobState>;
  attemptsMade: Generated<number>;
  maxAttempts: Generated<number>;
  backoffMs: Generated<number>;
  stalledCount: Generated<number>;
  opts: ColumnType<JobRetention, string | undefined, string>;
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

export interface DB {
  UploadedModel: UploadedModelTable;
  SliceResult: SliceResultTable;
  Quotation: QuotationTable;
  QuotationItem: QuotationItemTable;
  StatusHistory: StatusHistoryTable;
  QuotationCounter: QuotationCounterTable;
  AppSetting: AppSettingTable;
  SlicerProfileUpload: SlicerProfileUploadTable;
  jobs: JobsTable;
  kv: KvTable;
  kv_zset: KvZsetTable;
  schema_migrations: SchemaMigrationsTable;
}

export type UploadedModel = Selectable<UploadedModelTable>;
export type SliceResult = Selectable<SliceResultTable>;
export type Quotation = Selectable<QuotationTable>;
export type QuotationItem = Selectable<QuotationItemTable>;
export type StatusHistory = Selectable<StatusHistoryTable>;
export type AppSetting = Selectable<AppSettingTable>;
export type SlicerProfileUpload = Selectable<SlicerProfileUploadTable>;
export type Job = Selectable<JobsTable>;

export type NewUploadedModel = Insertable<UploadedModelTable>;
export type NewSliceResult = Insertable<SliceResultTable>;
export type NewQuotation = Insertable<QuotationTable>;
export type NewQuotationItem = Insertable<QuotationItemTable>;
export type NewSlicerProfileUpload = Insertable<SlicerProfileUploadTable>;
export type SliceResultUpdate = Updateable<SliceResultTable>;
export type UploadedModelUpdate = Updateable<UploadedModelTable>;
