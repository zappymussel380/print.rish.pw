/**
 * HS256 JSON Web Tokens on WebCrypto (replaces `jose` for the two cookie
 * tokens this app issues). Tokens keep the exact format jose produced —
 * header {"alg":"HS256"}, base64url segments, iss/aud/iat/exp claims — so
 * sessions issued before the switch stay valid.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function fromBase64url(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) return null;
  return new Uint8Array(Buffer.from(segment, "base64url"));
}

const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: Uint8Array): Promise<CryptoKey> {
  const id = Buffer.from(secret).toString("base64");
  let key = keyCache.get(id);
  if (!key) {
    key = crypto.subtle.importKey("raw", new Uint8Array(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    keyCache.set(id, key);
  }
  return key;
}

export interface SignOptions {
  issuer: string;
  audience: string;
  /** Lifetime in seconds from now. */
  ttlSeconds: number;
}

export async function signJwt(payload: Record<string, unknown>, secret: Uint8Array, options: SignOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({ alg: "HS256" })));
  const body = base64url(
    encoder.encode(
      JSON.stringify({ ...payload, iss: options.issuer, aud: options.audience, iat: now, exp: now + options.ttlSeconds }),
    ),
  );
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(`${header}.${body}`));
  return `${header}.${body}.${base64url(new Uint8Array(signature))}`;
}

export interface VerifyOptions {
  issuer: string;
  audience: string;
}

/** Verified payload, or null for anything malformed, forged, expired, not yet
 *  valid, or minted for another issuer/audience. Only HS256 is accepted. */
export async function verifyJwt<T = Record<string, unknown>>(
  token: string | undefined,
  secret: Uint8Array,
  options: VerifyOptions,
): Promise<T | null> {
  if (!token || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, bodyPart, signaturePart] = parts as [string, string, string];
  const headerBytes = fromBase64url(headerPart);
  const bodyBytes = fromBase64url(bodyPart);
  const signature = fromBase64url(signaturePart);
  if (!headerBytes || !bodyBytes || !signature) return null;

  let header: unknown;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(decoder.decode(headerBytes));
    payload = JSON.parse(decoder.decode(bodyBytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!header || typeof header !== "object" || (header as { alg?: unknown }).alg !== "HS256") return null;
  if ("crit" in (header as object)) return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;

  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), signature, encoder.encode(`${headerPart}.${bodyPart}`));
  if (!valid) return null;

  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== options.issuer) return null;
  const aud = payload.aud;
  if (!(aud === options.audience || (Array.isArray(aud) && aud.includes(options.audience)))) return null;
  if (typeof payload.exp !== "number" || payload.exp <= now) return null;
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > now)) return null;
  if (payload.iat !== undefined && typeof payload.iat !== "number") return null;
  return payload as T;
}
