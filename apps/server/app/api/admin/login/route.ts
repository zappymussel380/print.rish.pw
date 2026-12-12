import { guardMutation, jsonError, readJsonBody } from "@/lib/api-util";
import { adminPasswordHash } from "@/lib/admin-auth";
import { verifyPassword } from "@/lib/password";
import {
  RATE_LIMITS,
  releaseRateLimitReservation,
  reserveRateLimit,
  withLock,
} from "@/lib/security";
import { createAdminSession } from "@/lib/session";

// A password in a JSON wrapper — anything bigger is abuse.
const MAX_BODY_BYTES = 4 * 1024;

export async function POST(request: Request) {
  const guard = await guardMutation(request, "adminLogin", RATE_LIMITS.adminLogin);
  if (guard) return guard;

  const parsedBody = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.value;
  const password = (body as { password?: unknown })?.password;
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    Buffer.byteLength(password, "utf8") > 72
  ) {
    return jsonError(422, "MISSING_PASSWORD", "Enter the admin password");
  }

  const hash = await adminPasswordHash();
  if (!hash) return jsonError(409, "SETUP_REQUIRED", "This shop has no admin password yet — create one with the setup code.");

  // Per-IP fairness depends on correct proxy attribution. This constant-key
  // bucket independently caps guesses against the one administrator account,
  // even when an attacker rotates valid-looking addresses. Reserve before the
  // expensive hash, then refund successes and attempts that never ran.
  const globalLimit = await reserveRateLimit(
    "adminLoginGlobal",
    "all",
    RATE_LIMITS.adminLoginGlobal.max,
    RATE_LIMITS.adminLoginGlobal.windowSeconds,
  );
  if (!globalLimit.allowed) {
    const response = jsonError(429, "RATE_LIMITED", "Too many requests — please slow down", {
      retryAfterSeconds: globalLimit.retryAfterSeconds,
    });
    response.headers.set("Retry-After", String(globalLimit.retryAfterSeconds));
    return response;
  }
  const refundGlobalAttempt = async () => {
    if (!globalLimit.member) return;
    await releaseRateLimitReservation("adminLoginGlobal", "all", globalLimit.member).catch(
      () => {},
    );
  };

  // bcrypt is intentionally expensive and CPU-bound. Serialize verifications
  // across replicas so a distributed source cannot run many hashes in parallel.
  const ok = await withLock(
    "admin-password-verify",
    () => verifyPassword(password, hash),
    { leaseMs: 5_000, waitMs: 1_000 },
  );
  if (ok === null) {
    await refundGlobalAttempt();
    return jsonError(503, "LOGIN_BUSY", "Login is busy. Please retry.");
  }
  if (!ok) return jsonError(401, "INVALID_CREDENTIALS", "Incorrect password");

  await refundGlobalAttempt();
  await createAdminSession();
  return Response.json({ ok: true });
}
