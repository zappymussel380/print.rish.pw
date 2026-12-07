import { beforeEach, describe, expect, it } from "bun:test";
import { db, findSlice } from "@print/db";
import { insertSlice, useTestDatabase } from "@print/db/testing";
import { claimSliceAttempt, failLiveSliceAttempt, updateRunningSliceAttempt } from "./slice-state.js";

const ID = "11111111-1111-4111-8111-111111111111";
const identity = {
  id: ID,
  attemptId: "22222222-2222-4222-8222-222222222222",
  fileHash: "a".repeat(64),
  settingsKey: "pipeline:stl:PLA:200:15:auto",
};

beforeEach(async () => {
  useTestDatabase();
  await insertSlice({ ...identity });
});

const status = async () => (await findSlice(ID))?.status;
const setStatus = (value: "QUEUED" | "RUNNING" | "DONE" | "FAILED") =>
  db().updateTable("SliceResult").set({ status: value }).where("id", "=", ID).execute();

describe("slice attempt state fences", () => {
  it("claims only a live matching generation", async () => {
    await expect(claimSliceAttempt(identity, { status: "RUNNING" })).resolves.toBe(true);
    expect(await status()).toBe("RUNNING");
    // A resumed attempt may re-claim its own RUNNING row.
    await expect(claimSliceAttempt(identity, { status: "RUNNING" })).resolves.toBe(true);
    // Another generation of the same row may not.
    await expect(claimSliceAttempt({ ...identity, attemptId: "33333333-3333-4333-8333-333333333333" }, { status: "RUNNING" })).resolves.toBe(false);
  });

  it("reports a stale claim without reopening the row", async () => {
    await setStatus("DONE");
    await expect(claimSliceAttempt(identity, { status: "RUNNING" })).resolves.toBe(false);
    expect(await status()).toBe("DONE");
  });

  it("gates progress and terminal writes on RUNNING", async () => {
    await expect(updateRunningSliceAttempt(identity, { status: "DONE" })).resolves.toBe(false);
    expect(await status()).toBe("QUEUED");
    await setStatus("RUNNING");
    await expect(updateRunningSliceAttempt(identity, { status: "DONE" })).resolves.toBe(true);
    expect(await status()).toBe("DONE");
  });

  it("prevents a late failed event from overwriting terminal or newer work", async () => {
    await setStatus("DONE");
    await expect(failLiveSliceAttempt(identity, { status: "FAILED" })).resolves.toBe(false);
    expect(await status()).toBe("DONE");
    await setStatus("RUNNING");
    await expect(failLiveSliceAttempt({ ...identity, attemptId: "33333333-3333-4333-8333-333333333333" }, { status: "FAILED" })).resolves.toBe(false);
    await expect(failLiveSliceAttempt(identity, { status: "FAILED" })).resolves.toBe(true);
    expect(await status()).toBe("FAILED");
  });
});
