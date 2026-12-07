import { db, type SliceResultUpdate } from "@print/db";

export interface SliceAttemptIdentity {
  id: string;
  attemptId: string;
  fileHash: string;
  settingsKey: string;
}

function updateAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate) {
  return db()
    .updateTable("SliceResult")
    .set(data)
    .where("id", "=", identity.id)
    .where("attemptId", "=", identity.attemptId)
    .where("fileHash", "=", identity.fileHash)
    .where("settingsKey", "=", identity.settingsKey);
}

/** Claim a queued attempt, or resume the same attempt after the queue retries a
 * worker crash. A terminal row or a newer retry generation is never reopened. */
export async function claimSliceAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate): Promise<boolean> {
  const result = await updateAttempt(identity, data).where("status", "in", ["QUEUED", "RUNNING"]).executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** Persist progress or a processor result only while this exact attempt owns
 * RUNNING. This is the database half of the retry-generation fence. */
export async function updateRunningSliceAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate): Promise<boolean> {
  const result = await updateAttempt(identity, data).where("status", "=", "RUNNING").executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** The queue reports `failed` after processor exceptions. Fence that
 * asynchronous event so it cannot turn DONE, FAILED, or a newer retry
 * generation into a failure belonging to an older job. */
export async function failLiveSliceAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate): Promise<boolean> {
  const result = await updateAttempt(identity, data).where("status", "in", ["QUEUED", "RUNNING"]).executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}
