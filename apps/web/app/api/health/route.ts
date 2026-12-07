import { NextResponse } from "next/server";
import { kv, sql, db as database } from "@print/db";
import { sendOperatorAlert } from "@/lib/telegram";
import { createWorkerHeartbeatAlertMonitor } from "@/lib/worker-heartbeat-alert";
import { WORKER_HEARTBEAT_KEY } from "@print/shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface HealthSnapshot {
  ok: boolean;
  db: boolean;
  worker: boolean;
  checkedAt: number;
}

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
    sql`SELECT 1 FROM "schema_migrations" LIMIT 1`.execute(database()),
    kv.kvExists(WORKER_HEARTBEAT_KEY),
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

  return NextResponse.json(
    { ok: cached.ok, db: cached.db, worker: cached.worker },
    { status: cached.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
