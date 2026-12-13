import { cookies } from "../server/context";
import { signJwt, verifyJwt } from "./jwt";
import {
  ADMIN_AUDIENCE,
  QUOTE_AUDIENCE,
  TOKEN_ISSUER,
  adminCookieName as sharedAdminCookieName,
  quoteCookieName as sharedQuoteCookieName,
} from "@print/shared";
import { env } from "./env";

/**
 * Two signed, httpOnly cookies:
 *  - "qsid": anonymous quote session (48 h) — owns uploaded models until checkout.
 *  - "admin": admin dashboard session (12 h).
 * Both are HS256 JWTs signed with SESSION_SECRET; nothing sensitive is stored
 * client-side beyond the identifier/role.
 */

const QUOTE_TTL_SECONDS = 48 * 3600;
const ADMIN_TTL_SECONDS = 12 * 3600;

const secretKey = () => new TextEncoder().encode(env.sessionSecret);

// Mark cookies Secure only when the app is actually served over HTTPS (derived
// from APP_ORIGIN's scheme). This keeps sessions working when the app is reached
// over plain HTTP — e.g. a LAN IP for testing — while staying Secure in
// production behind the TLS-terminating proxy (APP_ORIGIN=https://…).
function secureCookies(): boolean {
  return env.appOrigin.startsWith("https://");
}

function quoteCookieName(): string {
  return sharedQuoteCookieName(secureCookies());
}

function adminCookieName(): string {
  return sharedAdminCookieName(secureCookies());
}

function cookieBase() {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: secureCookies(),
    path: "/",
    priority: "high" as const,
  };
}

async function sign(
  payload: Record<string, unknown>,
  ttlSeconds: number,
  audience: string,
): Promise<string> {
  return signJwt(payload, secretKey(), { issuer: TOKEN_ISSUER, audience, ttlSeconds });
}

async function verify<T>(token: string | undefined, audience: string): Promise<T | null> {
  return verifyJwt<T>(token, secretKey(), { issuer: TOKEN_ISSUER, audience });
}

// ---------------------------------------------------------------------------
// Quote session
// ---------------------------------------------------------------------------

export async function getQuoteSessionId(): Promise<string | null> {
  const store = await cookies();
  const payload = await verify<{ sid?: string }>(store.get(quoteCookieName())?.value, QUOTE_AUDIENCE);
  return payload?.sid ?? null;
}

/** Returns the existing session id or creates one, setting the cookie.
 *  Call only from route handlers (cookie mutation). */
export async function getOrCreateQuoteSessionId(): Promise<string> {
  const existing = await getQuoteSessionId();
  if (existing) return existing;
  const sid = crypto.randomUUID();
  const token = await sign({ sid }, QUOTE_TTL_SECONDS, QUOTE_AUDIENCE);
  const store = await cookies();
  store.set(quoteCookieName(), token, { ...cookieBase(), maxAge: QUOTE_TTL_SECONDS });
  return sid;
}

// ---------------------------------------------------------------------------
// Admin session
// ---------------------------------------------------------------------------

export async function isAdmin(): Promise<boolean> {
  const store = await cookies();
  const payload = await verify<{ role?: string }>(store.get(adminCookieName())?.value, ADMIN_AUDIENCE);
  return payload?.role === "admin";
}

export async function createAdminSession(): Promise<void> {
  const token = await sign({ role: "admin" }, ADMIN_TTL_SECONDS, ADMIN_AUDIENCE);
  const store = await cookies();
  store.set(adminCookieName(), token, { ...cookieBase(), maxAge: ADMIN_TTL_SECONDS });
}

export async function destroyAdminSession(): Promise<void> {
  const store = await cookies();
  store.delete(adminCookieName());
}

/** Verify an admin token taken from a request directly (the server's admin gate). */
export async function verifyAdminToken(token: string | undefined): Promise<boolean> {
  const payload = await verify<{ role?: string }>(token, ADMIN_AUDIENCE);
  return payload?.role === "admin";
}

// ---------------------------------------------------------------------------
// Backup unlock: the admin password entered again, for the parts of a backup
// that hold customer data (the database, the files). Its own short-lived
// cookie beside the admin session, scoped to the backup API.
// ---------------------------------------------------------------------------

const BACKUP_UNLOCK_AUDIENCE = "backup-unlock";
export const BACKUP_UNLOCK_TTL_SECONDS = 15 * 60;

function backupUnlockCookieName(): string {
  // No __Host- prefix: that requires Path=/, and this one is narrower.
  return secureCookies() ? "__Secure-rsp_backup" : "rsp_backup";
}

export async function createBackupUnlock(): Promise<void> {
  const token = await sign({ role: "admin", unlock: "backup" }, BACKUP_UNLOCK_TTL_SECONDS, BACKUP_UNLOCK_AUDIENCE);
  const store = await cookies();
  store.set(backupUnlockCookieName(), token, { ...cookieBase(), path: "/api/admin/backup", maxAge: BACKUP_UNLOCK_TTL_SECONDS });
}

/** Whether the admin re-entered the password in the last 15 minutes. */
export async function hasBackupUnlock(): Promise<boolean> {
  const store = await cookies();
  const payload = await verify<{ role?: string; unlock?: string }>(store.get(backupUnlockCookieName())?.value, BACKUP_UNLOCK_AUDIENCE);
  return payload?.role === "admin" && payload.unlock === "backup";
}
