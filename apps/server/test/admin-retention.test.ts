import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { getSetting } from "@print/db";
import { insertItem, insertModel, insertQuotation, settingKeys, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/queue")) } as typeof import("@/lib/queue"),
] as const;

const apiUtil = vi.hoisted(() => ({
  requireAdminApi: vi.fn(async (): Promise<Response | null> => null),
  jsonError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
  readJsonBody: vi.fn(),
}));
const queue = vi.hoisted(() => ({ add: vi.fn(), getJob: vi.fn(), remove: vi.fn() }));
const origin = vi.hoisted(() => ({ ok: true }));

vi.mock("@/lib/api-util", async () => ({ ...__actual[0], ...(await (() => apiUtil)()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[1], ...(await (() => ({ assertSameOrigin: () => origin.ok }))()) }));
vi.mock("@/lib/queue", async () => ({ ...__actual[2], ...(await (() => ({ getMaintenanceQueue: () => queue }))()) }));

const route = await import("@/app/api/admin/retention/route");
const purge = await import("@/app/api/admin/retention/purge/route");

const req = (query = "") => ({ url: `https://shop.test/api/admin/retention/purge${query}` }) as unknown as Request;
const body = (value: unknown) => apiUtil.readJsonBody.mockResolvedValueOnce({ ok: true, value });

beforeEach(() => {
  useTestDatabase();
  queue.add.mockReset().mockResolvedValue({});
  queue.getJob.mockReset().mockResolvedValue(null);
  queue.remove.mockReset().mockResolvedValue(undefined);
  apiUtil.requireAdminApi.mockResolvedValue(null);
  origin.ok = true;
  vi.stubEnv("UPLOAD_RETENTION_HOURS", "48");
  vi.stubEnv("FILE_RETENTION_DAYS", "30");
  vi.stubEnv("QUOTATION_RETENTION_DAYS", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/admin/retention", () => {
  it("shows the server's defaults until saved", async () => {
    expect(await (await route.GET()).json()).toMatchObject({
      saved: false,
      settings: { uploadRetentionDays: 2, fileRetentionDays: 30, quotationRetentionDays: 90 },
      policy: { uploadRetentionHours: 48 },
    });
  });

  it("saves the owner's policy, keeping finished quotations for good if asked", async () => {
    body({ uploadRetentionDays: 3, fileRetentionDays: 60, quotationRetentionDays: null });
    const res = await route.PUT(req());
    expect(res.status).toBe(200);
    expect((await getSetting("retention"))).toEqual({ uploadRetentionDays: 3, fileRetentionDays: 60, quotationRetentionDays: null });
    expect(await (await route.GET()).json()).toMatchObject({ saved: true, policy: { uploadRetentionHours: 72, quotationRetentionDays: null } });
  });

  it("refuses days out of range, and anyone but the admin", async () => {
    body({ uploadRetentionDays: 0, fileRetentionDays: 30, quotationRetentionDays: 90 });
    expect((await route.PUT(req())).status).toBe(422);
    body({ uploadRetentionDays: 2, fileRetentionDays: 30, quotationRetentionDays: 3 });
    expect((await route.PUT(req())).status).toBe(422);
    origin.ok = false;
    expect((await route.PUT(req())).status).toBe(403);
    apiUtil.requireAdminApi.mockResolvedValue(Response.json({}, { status: 401 }));
    expect((await route.GET()).status).toBe(401);
    expect(await settingKeys()).toEqual([]);
  });
});

describe("/api/admin/retention/purge", () => {
  it("previews what a purge would delete: uploads never quoted, finished quotations' files", async () => {
    const old = new Date(Date.now() - 40 * 86_400_000);
    const recent = new Date(Date.now() - 86_400_000);
    // Uploads: two old unquoted, one recent unquoted, one old but quoted.
    await insertModel({ createdAt: old });
    await insertModel({ createdAt: old });
    await insertModel({ createdAt: recent });
    // Finished files: only models whose every quotation finished before the cutoff.
    const doneOld = await insertQuotation({ status: "DELIVERED", updatedAt: old });
    const doneRecent = await insertQuotation({ status: "COMPLETED", updatedAt: recent });
    const live = await insertQuotation({ status: "PRINTING", updatedAt: old });
    const purgeable = await insertModel({ createdAt: old });
    await insertItem({ quotationId: doneOld.id, modelId: purgeable.id });
    const sharedWithLive = await insertModel({ createdAt: old });
    await insertItem({ quotationId: doneOld.id, modelId: sharedWithLive.id });
    await insertItem({ quotationId: live.id, modelId: sharedWithLive.id });
    await insertItem({ quotationId: doneRecent.id });

    const res = await purge.GET(req("?olderThanDays=30"));
    expect(await res.json()).toEqual({ uploads: 2, finishedFiles: 1 });
    expect((await purge.GET(req("?olderThanDays=0"))).status).toBe(422);
  });

  it("queues one purge job that never deletes quotations", async () => {
    body({ olderThanDays: 30 });
    const res = await purge.POST(req());
    expect(res.status).toBe(202);
    expect(queue.add).toHaveBeenCalledWith("purge", { kind: "purge", olderThanDays: 30 }, { jobId: "purge" });
    queue.add.mockRejectedValueOnce(new Error("database busy"));
    body({ olderThanDays: 30 });
    expect((await purge.POST(req())).status).toBe(503);
  });

  it("clears a failed purge first, since the queue ignores an add whose job id still exists", async () => {
    queue.getJob.mockResolvedValue({ state: "failed" });
    body({ olderThanDays: 7 });
    expect((await purge.POST(req())).status).toBe(202);
    expect(queue.getJob).toHaveBeenCalledWith("purge");
    expect(queue.remove).toHaveBeenCalledWith("purge");
    expect(queue.remove.mock.invocationCallOrder[0]!).toBeLessThan(queue.add.mock.invocationCallOrder[0]!);
    expect(queue.add).toHaveBeenCalledWith("purge", { kind: "purge", olderThanDays: 7 }, { jobId: "purge" });
  });

  it("says so, rather than claiming to queue, while a purge is still running", async () => {
    queue.getJob.mockResolvedValue({ state: "active" });
    body({ olderThanDays: 7 });
    const res = await purge.POST(req());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "PURGE_RUNNING" } });
    expect(queue.remove).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });
});
