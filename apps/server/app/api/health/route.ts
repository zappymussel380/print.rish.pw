import { get, kv, sql } from "@print/db";
import { sendOperatorAlert } from "@/lib/telegram";
import { createWorkerHeartbeatAlertMonitor } from "@/lib/worker-heartbeat-alert";
import { WORKER_HEARTBEAT_KEY } from "@print/shared";

interface HealthSnapshot {
  ok: boolean;
  db: boolean;
  worker: boolean;
  checkedAt: number;
}

/** Different after every restart: the browser waits for a new one after
 *  saving server settings (lib/restart-client.ts). Not secret. */
const BOOT = Math.random().toString(36).slice(2, 10);

let cached: HealthSnapshot | null = null;
let pending: Promise<HealthSnapshot> | null = null;
const CACHE_MS = 5_000;
const workerHeartbeatMonitor = createWorkerHeartbeatAlertMonitor((message) =>
  sendOperatorAlert("worker_heartbeat", message),
);

async function checkHealth(): Promise<HealthSnapshot> {
  const [db, workerHeartbeat] = await Promise.allSettled([
    // Reading a table (not just SELECT 1) also catches an unmigrated or
    // replaced database file.
    (async () => get(sql`SELECT 1 FROM "schema_migrations" LIMIT 1`))(),
    (async () => kv.kvExists(WORKER_HEARTBEAT_KEY))(),
  ]);
  const dbOk = db.status === "fulfilled";
  const workerOk = dbOk && workerHeartbeat.status === "fulfilled" && workerHeartbeat.value;
  workerHeartbeatMonitor.observe(workerOk);
  return { ok: dbOk, db: dbOk, worker: workerOk, checkedAt: Date.now() };
}

/** Liveness/readiness probe: verifies the database is readable and reports
 *  whether the worker's heartbeat is current. */
export async function GET() {
  if (!cached || Date.now() - cached.checkedAt >= CACHE_MS) {
    pending ??= checkHealth().finally(() => {
      pending = null;
    });
    cached = await pending;
  }

  return Response.json(
    { ok: cached.ok, db: cached.db, worker: cached.worker, boot: BOOT },
    { status: cached.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
