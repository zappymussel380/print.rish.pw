import { run, sql, type SliceResult } from "@print/db";

export interface SliceAttemptIdentity {
  id: string;
  attemptId: string;
  fileHash: string;
  settingsKey: string;
}

export type SliceResultUpdate = Partial<Omit<SliceResult, "id" | "createdAt">>;

/** Update the row only if it is still this exact attempt and its status is one
 *  of `statuses`; true when it was. */
function updateAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate, statuses: readonly SliceResult["status"][]): boolean {
  return (
    run(sql`
      UPDATE "SliceResult" SET ${sql.set(data)}
      WHERE "id" = ${identity.id} AND "attemptId" = ${identity.attemptId}
        AND "fileHash" = ${identity.fileHash} AND "settingsKey" = ${identity.settingsKey}
        AND "status" IN ${sql.in(statuses)}`).changes === 1
  );
}

/** Claim a queued attempt, or resume the same attempt after the queue retries a
 * worker crash. A terminal row or a newer retry generation is never reopened. */
export async function claimSliceAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate): Promise<boolean> {
  return updateAttempt(identity, data, ["QUEUED", "RUNNING"]);
}

/** Persist progress or a processor result only while this exact attempt owns
 * RUNNING. This is the database half of the retry-generation fence. */
export async function updateRunningSliceAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate): Promise<boolean> {
  return updateAttempt(identity, data, ["RUNNING"]);
}

/** The queue reports `failed` after processor exceptions. Fence that
 * asynchronous event so it cannot turn DONE, FAILED, or a newer retry
 * generation into a failure belonging to an older job. */
export async function failLiveSliceAttempt(identity: SliceAttemptIdentity, data: SliceResultUpdate): Promise<boolean> {
  return updateAttempt(identity, data, ["QUEUED", "RUNNING"]);
}
