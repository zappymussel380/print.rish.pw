import { z } from "zod";
import { colourKeySchema } from "./quote-schema";
import {
  INFILL_MAX_PCT,
  INFILL_MIN_PCT,
  MATERIAL_IDS,
  MAX_QUANTITY,
  SUPPORT_MODES,
  type BoundingBoxMm,
  type ModelConfig,
} from "./quote-types";
import { type ModelFormat } from "./filename";
import { UUID_PATTERN, UUID_RE } from "./uuid";

/** Job queue name shared by the web producer and worker consumer. */
export const INGEST_QUEUE = "ingest";

/** Admission is intentionally small: every waiting job owns a customer file
 * and a worst-case canonical-output disk reservation. */
export const INGEST_MAX_WAITING = 25;
export const INGEST_JOB_RETENTION_SECONDS = 60 * 60;
export const INGEST_ADMISSION_TTL_SECONDS = 2 * 60 * 60;
export const INGEST_ADMISSION_KEY = "queue:ingest:admission";
/** Key the worker refreshes every 10 s (30 s expiry) while it is alive. */
export const WORKER_HEARTBEAT_KEY = "worker:heartbeat";
export const UPLOAD_STORAGE_RESERVATION_KEY = "storage:upload-reservations";

const uuidSchema = z.string().regex(UUID_RE);
export const modelFormatSchema = z.enum(["stl", "3mf", "obj", "amf"]);
/** What customers may upload: mesh formats plus STEP (converted at ingest). */
export const uploadFormatSchema = z.enum(["stl", "3mf", "obj", "amf", "step"]);
const publicFailureSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    message: z.string().min(1).max(500),
  })
  .strict();

export const ingestJobDataSchema = z
  .object({
    tmpName: uuidSchema,
    sessionId: uuidSchema,
    originalName: z.string().min(1).max(255),
    format: uploadFormatSchema,
    sizeBytes: z.number().int().positive().max(1024 * 1024 * 1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    reservationMember: z.string().regex(new RegExp(`^\\d{1,15}:${UUID_PATTERN}$`, "i")),
    /** Set by the worker only for customer-safe, expected failures. Raw
     * Raw queue failure reasons are never returned by the status endpoint. */
    publicFailure: publicFailureSchema.optional(),
  })
  .strict();

export type IngestJobData = z.infer<typeof ingestJobDataSchema>;
export type IngestPublicFailure = z.infer<typeof publicFailureSchema>;

export interface UploadedModelDto {
  id: string;
  originalName: string;
  format: string;
  sizeBytes: number;
  bboxMm: BoundingBoxMm;
  volumeCm3: number;
  triangleCount?: number;
  fitsBed: boolean;
  /** Parts packed into this model. Present only when it holds more than one. */
  partCount?: number;
  defaultConfig?: Partial<ModelConfig>;
  sourceConfig?: Partial<ModelConfig>;
  lockedConfig?: Partial<Record<keyof ModelConfig, true>>;
}

export const partialConfigSchema = z
  .object({
    material: z.enum(MATERIAL_IDS),
    // Same shape check as a customer's own choice; availability is the gate.
    colour: colourKeySchema,
    layerHeightUm: z.union([z.literal(120), z.literal(160), z.literal(200)]),
    infillPct: z.number().int().min(INFILL_MIN_PCT).max(INFILL_MAX_PCT),
    supports: z.enum(SUPPORT_MODES),
    quantity: z.number().int().min(1).max(MAX_QUANTITY),
  })
  .partial()
  .strict();
export const lockedConfigSchema = z
  .object({
    material: z.literal(true).optional(),
    colour: z.literal(true).optional(),
    layerHeightUm: z.literal(true).optional(),
    infillPct: z.literal(true).optional(),
    supports: z.literal(true).optional(),
    quantity: z.literal(true).optional(),
  })
  .strict();

export const uploadedModelDtoSchema: z.ZodType<UploadedModelDto> = z
  .object({
    id: uuidSchema,
    originalName: z.string().min(1).max(255),
    format: modelFormatSchema,
    sizeBytes: z.number().int().positive(),
    bboxMm: z
      .object({ x: z.number(), y: z.number(), z: z.number() })
      .strict(),
    volumeCm3: z.number().nonnegative(),
    triangleCount: z.number().int().nonnegative().optional(),
    fitsBed: z.boolean(),
    partCount: z.number().int().positive().max(1024).optional(),
    defaultConfig: partialConfigSchema.optional(),
    sourceConfig: partialConfigSchema.optional(),
    lockedConfig: lockedConfigSchema.optional(),
  })
  .strict();

export const ingestJobResultSchema = z
  .object({
    model: uploadedModelDtoSchema,
    models: z.array(uploadedModelDtoSchema).min(1),
  })
  .strict();

export type IngestJobResult = z.infer<typeof ingestJobResultSchema>;

/** `position` is a count of jobs ahead, so zero means this upload is next. */
export interface UploadAcceptedDto {
  ticket: string;
  position: number;
}

export type UploadTicketDto =
  | { status: "queued"; position: number; processorOnline: boolean }
  | { status: "processing" }
  | ({ status: "done" } & IngestJobResult)
  | { status: "failed"; error: IngestPublicFailure };

export function isModelFormat(value: string): value is ModelFormat {
  return modelFormatSchema.safeParse(value).success;
}

export function publicIngestFailure(
  code: string,
  message: string,
): IngestPublicFailure {
  return publicFailureSchema.parse({ code, message });
}
