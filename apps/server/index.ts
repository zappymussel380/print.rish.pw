/**
 * The Bun server: every /api/* route, the server-rendered public pages
 * (./pages) and their /assets/. The compose nginx sends those paths here and
 * the rest (the quote builder, the admin dashboard) to Next.
 */
import { closeDatabase } from "@print/db";
import { logger } from "./lib/logger";
import { loadAssets } from "./pages/assets";
import { handle } from "./server/router";

const port = Number(process.env.PORT ?? 3001);
// Not HOSTNAME: Docker and most shells set that to the machine's own name.
// Loopback by default outside production, so `pnpm dev` is not exposed on the
// LAN; the container listens on every interface of its private network.
const hostname = process.env.API_HOST ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");

const server = Bun.serve({
  port,
  hostname,
  // Model uploads are capped at 300 MiB by the route; leave room for multipart
  // framing. Every other route enforces its own, much smaller, byte ceiling.
  maxRequestBodySize: 302 * 1024 * 1024,
  // Seconds a connection may sit with no bytes moving. Slow uploads keep
  // sending, so this only reaps stalled clients; the route's own 10-minute
  // absolute deadline still applies.
  idleTimeout: 120,
  fetch: handle,
  error(error) {
    logger.error({ err: String(error) }, "server error");
    return Response.json({ error: { code: "INTERNAL", message: "Something went wrong." } }, { status: 500 });
  },
});

logger.info({ port: server.port }, "api server listening");
// Bundle the page scripts now rather than on the first page request.
loadAssets().catch((error: unknown) => logger.error({ err: String(error) }, "client asset build failed"));

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "api server stopping");
  await server.stop();
  closeDatabase();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
