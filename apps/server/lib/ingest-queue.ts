import { kv, transaction, type Queue } from "@print/db";
import {
  INGEST_ADMISSION_KEY,
  INGEST_ADMISSION_TTL_SECONDS,
  INGEST_MAX_WAITING,
  type IngestJobData,
  type IngestJobResult,
} from "@print/shared";

export interface IngestAdmission {
  /** Conservative count of admitted jobs ahead at the instant of admission. */
  position: number;
}

/** Atomically reserve one of the bounded ingest slots across every process.
 * Queued/active jobs account for durable work; the admission markers cover
 * only the reserve→add gap and ambiguous producer outcomes. Markers expire
 * independently, so a crash can reduce capacity temporarily but never leak it. */
export async function reserveIngestAdmission(
  queue: Queue<IngestJobData, IngestJobResult>,
  ticket: string,
): Promise<IngestAdmission | null> {
  const position = await transaction(async () => {
    const now = Date.now();
    const expiresAt = now + INGEST_ADMISSION_TTL_SECONDS * 1000;
    // Marker score = its expiry instant.
    await kv.zRemUpTo(INGEST_ADMISSION_KEY, now, now);
    if (await kv.zHas(INGEST_ADMISSION_KEY, ticket, now)) return -2;
    const count = (await kv.zCard(INGEST_ADMISSION_KEY, now)) + (await queue.count(["waiting", "active"]));
    if (count >= INGEST_MAX_WAITING) return -1;
    await kv.zAdd(INGEST_ADMISSION_KEY, ticket, expiresAt, (INGEST_ADMISSION_TTL_SECONDS + 60) * 1000);
    return count;
  });
  if (position === -1) return null;
  if (!Number.isInteger(position) || position < 0 || position >= INGEST_MAX_WAITING) {
    throw new Error("Ingest admission returned an invalid result");
  }
  return { position };
}

/** Release only a producer-owned marker. Worker terminal cleanup uses the same
 * shared key after ownership has transferred. */
export async function releaseIngestAdmission(ticket: string): Promise<void> {
  await kv.zRem(INGEST_ADMISSION_KEY, ticket);
}

/** Count of active/waiting jobs ahead of `ticket`, or null when it is neither. */
export async function getIngestCountAhead(
  queue: Queue<IngestJobData, IngestJobResult>,
  ticket: string,
): Promise<number | null> {
  return queue.countAhead(ticket);
}
