import { adminPasswordHash } from "@/lib/admin-auth";
import { guardMutation, jsonError, readJsonBody, requireAdminApi } from "@/lib/api-util";
import { verifyPassword } from "@/lib/password";
import { RATE_LIMITS, releaseRateLimitReservation, reserveRateLimit, withLock } from "@/lib/security";
import { BACKUP_UNLOCK_TTL_SECONDS, createBackupUnlock } from "@/lib/session";

const MAX_BODY_BYTES = 4 * 1024;

/** Admin: enter the password again to back up or restore the database and the
 *  customer files. Its own per-address limit; guesses also count against the
 *  global sign-in limit. */
export async function POST(request: Request) {
  const auth = await requireAdminApi();
  if (auth) return auth;
  const guard = await guardMutation(request, "backupUnlock", RATE_LIMITS.backupUnlock);
  if (guard) return guard;
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const password = (body.value as { password?: unknown })?.password;
  if (typeof password !== "string" || password.length === 0 || Buffer.byteLength(password, "utf8") > 72) {
    return jsonError(422, "MISSING_PASSWORD", "Enter the admin password");
  }
  const hash = await adminPasswordHash();
  if (!hash) return jsonError(409, "SETUP_REQUIRED", "This shop has no admin password yet.");

  const global = await reserveRateLimit(
    "adminLoginGlobal",
    "all",
    RATE_LIMITS.adminLoginGlobal.max,
    RATE_LIMITS.adminLoginGlobal.windowSeconds,
  );
  if (!global.allowed) {
    const response = jsonError(429, "RATE_LIMITED", "Too many requests — please slow down", {
      retryAfterSeconds: global.retryAfterSeconds,
    });
    response.headers.set("Retry-After", String(global.retryAfterSeconds));
    return response;
  }
  const refund = async () => {
    if (global.member) await releaseRateLimitReservation("adminLoginGlobal", "all", global.member).catch(() => {});
  };
  const ok = await withLock("admin-password-verify", () => verifyPassword(password, hash), { leaseMs: 5_000, waitMs: 1_000 });
  if (ok === null) {
    await refund();
    return jsonError(503, "LOGIN_BUSY", "Busy. Please retry.");
  }
  if (!ok) return jsonError(401, "INVALID_CREDENTIALS", "Incorrect password");
  await refund();
  await createBackupUnlock();
  return Response.json({ ok: true, expiresInSeconds: BACKUP_UNLOCK_TTL_SECONDS });
}
