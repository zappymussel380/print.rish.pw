import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { closeDatabase, kv, useDatabase } from "@print/db";
import { useTestDatabase } from "@print/db/testing";
import { WORKER_HEARTBEAT_KEY } from "@print/shared";
const __actual = [
  { ...(await import("@/lib/telegram")) } as typeof import("@/lib/telegram"),
  { ...(await import("@/lib/worker-heartbeat-alert")) } as typeof import("@/lib/worker-heartbeat-alert"),
] as const;

const mocks = vi.hoisted(() => ({
  observe: vi.fn(),
  sendOperatorAlert: vi.fn(),
}));

vi.mock("@/lib/telegram", async () => ({ ...__actual[0], ...(await (() => ({
  sendOperatorAlert: mocks.sendOperatorAlert,
}))()) }));

vi.mock("@/lib/worker-heartbeat-alert", async () => ({ ...__actual[1], ...(await (() => ({
  createWorkerHeartbeatAlertMonitor: () => ({ observe: mocks.observe }),
}))()) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  useTestDatabase();
});

let generation = 0;
async function getHealth() {
  // A fresh module per call: the route caches its snapshot at module scope.
  const { GET } = (await import(`@/app/api/health/route?fresh=${++generation}`)) as typeof import("@/app/api/health/route");
  return GET();
}

describe("health route", () => {
  it("reports a live worker heartbeat", async () => {
    await kv.kvSet(WORKER_HEARTBEAT_KEY, String(Date.now()), { ttlMs: 30_000 });
    const response = await getHealth();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, db: true, worker: true, boot: expect.any(String) });
    expect(mocks.observe).toHaveBeenCalledWith(true);
  });

  it("observes a missing or expired heartbeat without failing the web health", async () => {
    await kv.kvSet(WORKER_HEARTBEAT_KEY, "1", { ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const response = await getHealth();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, db: true, worker: false, boot: expect.any(String) });
    expect(mocks.observe).toHaveBeenCalledWith(false);
  });

  it("is unavailable when the database can't be queried", async () => {
    closeDatabase();
    // A database with no schema: every query fails.
    useDatabase(":memory:");
    const response = await getHealth();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ ok: false, db: false });
    expect(mocks.observe).toHaveBeenCalledWith(false);
  });
});
