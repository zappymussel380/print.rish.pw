import { isIP } from "node:net";
import { UPLOAD_STORAGE_RESERVATION_KEY } from "@print/shared";
import { env } from "./env";
import { kv, transaction } from "@print/db";

/**
 * CSRF guard for mutating route handlers.
 *
 * The app is same-origin only (no cross-site API consumers), so the modern,
 * token-free approach applies: require `Sec-Fetch-Site: same-origin` where the
 * browser sends it, otherwise require a matching Origin. Session cookies are
 * additionally SameSite=Strict and host-prefixed in production.
 *
 * Origin matches when it is APP_ORIGIN, or when it names the host the request
 * was sent to — a site opened through a tunnel or proxy at another address
 * than the installer recorded (a local-mode install behind the owner's own
 * Cloudflare Tunnel) still works. That stays CSRF-proof: a page on another
 * site can't send an Origin naming this host. Hostnames only, as nginx's
 * `$host` drops the port.
 */
export function assertSameOrigin(request: Request): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");
  if (secFetchSite) {
    if (secFetchSite !== "same-origin") return false;
    // Modern browsers sometimes omit Origin when Fetch Metadata already proves
    // same-origin. If both exist, require both signals to agree.
    return origin === null || originMatches(origin, request);
  }
  // Legacy browsers/clients must provide an origin. Production never
  // whitelists localhost; development already has localhost as APP_ORIGIN.
  return origin !== null && originMatches(origin, request);
}

function originMatches(origin: string, request: Request): boolean {
  if (origin === env.appOrigin) return true;
  const host = request.headers.get("host");
  if (!host) return false;
  let originHost: string;
  let requestHost: string;
  try {
    originHost = new URL(origin).hostname;
    requestHost = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return originHost !== "" && originHost === requestHost;
}

/**
 * Client IP for rate limiting. The compose proxy always overwrites X-Real-IP;
 * X-Forwarded-For is deliberately ignored because it is a multi-hop audit
 * field, not an authenticated identity. Validation/canonicalization keeps
 * malformed and equivalent textual addresses from creating arbitrary rate-limit
 * keys. It is hygiene only: proxy trust and firewall configuration establish
 * provenance.
 */
export function clientIp(request: Request): string {
  const value = request.headers.get("x-real-ip")?.trim();
  if (!value || value.length > 64 || value.includes("%")) return "unknown";

  const version = isIP(value);
  if (version === 4) return value;
  if (version === 6) {
    // WHATWG URL serialization gives one compressed, lower-case IPv6 form.
    // Zone identifiers are rejected above because they are local interface
    // annotations, not meaningful public-client identities.
    try {
      return new URL(`http://[${value}]/`).hostname.slice(1, -1);
    } catch {
      return "unknown";
    }
  }
  return "unknown";
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimitReservation extends RateLimitResult {
  member?: string;
}

/** Serialize a short critical section across processes. Returns null when
 * the lock stays busy past waitMs. Release is token-checked, so it cannot
 * delete a newer owner's lease after this one expired. */
export async function withLock<T>(
  name: string,
  action: () => Promise<T>,
  options: { leaseMs?: number; waitMs?: number } = {},
): Promise<T | null> {
  const leaseMs = options.leaseMs ?? 360_000;
  const waitMs = options.waitMs ?? 30_000;
  const key = `lock:${name}`;
  const token = crypto.randomUUID();
  const deadline = Date.now() + waitMs;

  while (!kv.kvSet(key, token, { ttlMs: leaseMs, nx: true })) {
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 75 + Math.floor(Math.random() * 75)));
  }

  try {
    return await action();
  } finally {
    try {
      kv.kvDelIfEquals(key, token);
    } catch {
      // the lease expires on its own
    }
  }
}

/** Fixed-window byte budget for expensive request bodies. Request-count limits
 * alone allow a handful of legal 300 MiB uploads to consume gigabytes of disk
 * and bandwidth. Over-budget requests remain charged so retries cannot reduce
 * the accounting total. */
export async function rateLimitBytes(
  bucket: string,
  subject: string,
  costBytes: number,
  maxBytes: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const slot = Math.floor(now / windowMs);
  const key = `rlb:${bucket}:${slot}:${subject}`;
  const total = kv.kvIncrBy(key, costBytes, { ttlMs: (windowSeconds + 5) * 1000 });
  return {
    allowed: total <= maxBytes,
    retryAfterSeconds: total <= maxBytes ? 0 : Math.max(1, Math.ceil((slot + 1) * windowMs / 1000 - now / 1000)),
  };
}

/** Reserve shared upload capacity before accepting a large body. Members encode
 * their byte cost and expire on their own, so a crashed request cannot leak a
 * permanent reservation. */
export async function reserveStorageBytes(
  costBytes: number,
  capacityBytes: number,
  ttlSeconds = 15 * 60,
): Promise<string | null> {
  if (costBytes <= 0 || capacityBytes < costBytes) return null;
  const cost = Math.ceil(costBytes);
  const member = `${cost}:${crypto.randomUUID()}`;
  return transaction(() => {
    const now = Date.now();
    kv.zRemUpTo(UPLOAD_STORAGE_RESERVATION_KEY, now);
    let total = 0;
    for (const entry of kv.zMembers(UPLOAD_STORAGE_RESERVATION_KEY, now)) {
      const separator = entry.member.indexOf(":");
      if (separator > 0) total += Number(entry.member.slice(0, separator)) || 0;
    }
    if (total + cost > Math.floor(capacityBytes)) return null;
    // Score = expiry instant, so pruning "score <= now" drops expired holds.
    kv.zAdd(UPLOAD_STORAGE_RESERVATION_KEY, member, now + ttlSeconds * 1000, (ttlSeconds + 60) * 1000);
    return member;
  });
}

export async function releaseStorageReservation(member: string): Promise<void> {
  kv.zRem(UPLOAD_STORAGE_RESERVATION_KEY, member);
}

/**
 * Sliding-window rate limiter: one scored set per (bucket, subject), members
 * are admitted request timestamps; entries older than the window are pruned on
 * each call. Rejected attempts are not recorded, so a flood cannot grow the set.
 */
export async function reserveRateLimit(
  bucket: string,
  ip: string,
  maxRequests: number,
  windowSeconds: number,
): Promise<RateLimitReservation> {
  const key = `rl:${bucket}:${ip}`;
  return transaction(() => {
    const now = Date.now();
    const windowStart = now - windowSeconds * 1000;
    kv.zRemUpTo(key, windowStart, now);
    const members = kv.zMembers(key, now);
    if (members.length >= maxRequests) {
      const oldestTs = members[0]?.score ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldestTs + windowSeconds * 1000 - now) / 1000)),
      };
    }
    const member = `${now}:${crypto.randomUUID()}`;
    kv.zAdd(key, member, now, windowSeconds * 1000);
    return { allowed: true, retryAfterSeconds: 0, member };
  });
}

/** Refund a reserved admission when the protected operation fails before it
 * creates durable state. Callers never receive arbitrary keys; the
 * bucket/subject pair is reconstructed here. */
export async function releaseRateLimitReservation(
  bucket: string,
  subject: string,
  member: string,
): Promise<void> {
  kv.zRem(`rl:${bucket}:${subject}`, member);
}

export async function rateLimit(
  bucket: string,
  ip: string,
  maxRequests: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const { allowed, retryAfterSeconds } = await reserveRateLimit(
    bucket,
    ip,
    maxRequests,
    windowSeconds,
  );
  return { allowed, retryAfterSeconds };
}

export const RATE_LIMITS = {
  // Three full quotes' worth (MAX_MODELS_PER_SESSION is 20): one quote plus a
  // few retries or re-drops mustn't lock a customer out. The byte budget
  // (UPLOAD_WINDOW_MB), the storage reservation and the per-quote cap bound
  // what uploads can cost; this only stops a request flood.
  upload: { max: 60, windowSeconds: 600 },
  modelMutation: { max: 60, windowSeconds: 600 },
  slice: { max: 60, windowSeconds: 600 },
  slicePoll: { max: 3000, windowSeconds: 600 },
  // One quote can legitimately poll all twenty upload tickets every ~1.5 s.
  // Keep this generous, but key it by IP + session (not attacker-chosen ticket)
  // so rotating random UUIDs cannot create an unbounded rate-limit-key bypass.
  uploadPoll: { max: 10_000, windowSeconds: 600 },
  checkout: { max: 5, windowSeconds: 600 },
  // Cross-IP circuit breaker for permanent PII rows, PDFs, and external
  // notifications. It bounds botnet/storage amplification; upstream bot
  // controls remain necessary because exhausting it can deny service.
  checkoutGlobal: { max: 200, windowSeconds: 86_400 },
  adminLogin: { max: 5, windowSeconds: 900 },
  // IP-independent backstop for the single administrator account. Successful
  // and lock-busy attempts are refunded; failed password guesses retain their
  // reservation. This remains effective if client-IP attribution is broken or
  // an attacker rotates addresses, at the cost of a bounded login-DoS lever.
  adminLoginGlobal: { max: 25, windowSeconds: 900 },
  // Entering the admin password again for a database/files backup (already
  // signed in). Its own per-address bucket, so it can't lock the admin out of
  // signing in; every guess still counts against adminLoginGlobal.
  backupUnlock: { max: 5, windowSeconds: 900 },
  pdf: { max: 30, windowSeconds: 600 },
  quotationAccess: { max: 10, windowSeconds: 900 },
  contact: { max: 5, windowSeconds: 600 },
  // Shipping estimate hits the paid Shiprocket API. Defence is layered (see
  // app/api/shipping/route.ts): the request must come from a quote session that
  // has actually sliced a model, results are cached 24 h (cache hits cost
  // nothing and don't consume this budget), and a global daily cap backstops
  // the bill. This per-(IP + browser) window just stops one client hammering
  // distinct pincodes — a few genuine address checks, then a cool-off.
  shipping: { max: 4, windowSeconds: 900 },
  // Coarse frequency gate applied BEFORE the DB rebuild, so the endpoint can't
  // be used as a database-saturation target (each request otherwise runs a
  // per-item lookup). Generous enough for real use; cache hits stay free of the
  // `shipping` budget above.
  shippingRequest: { max: 20, windowSeconds: 300 },
} as const;
