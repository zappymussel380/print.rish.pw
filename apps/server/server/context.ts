/**
 * Per-request context for the API server: the incoming cookies and the
 * Set-Cookie headers handlers queue, carried by AsyncLocalStorage so library
 * code can call `cookies()` without threading the request through every
 * function.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface CookieOptions {
  httpOnly?: boolean;
  sameSite?: "strict" | "lax" | "none";
  secure?: boolean;
  path?: string;
  maxAge?: number;
  expires?: Date;
  priority?: "low" | "medium" | "high";
}

interface RequestContext {
  headers: Headers;
  cookies: Map<string, string>;
  setCookies: string[];
}

const storage = new AsyncLocalStorage<RequestContext>();

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Parse a Cookie header. First occurrence of a name wins, like browsers send
 *  the most specific cookie first. Values are not URI-decoded: every cookie
 *  this app issues is a token in the cookie-octet alphabet. */
export function parseCookieHeader(header: string | null): Map<string, string> {
  const jar = new Map<string, string>();
  if (!header) return jar;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    if (COOKIE_NAME_RE.test(name) && !jar.has(name)) jar.set(name, value);
  }
  return jar;
}

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  if (!COOKIE_NAME_RE.test(name)) throw new Error(`Invalid cookie name ${name}`);
  if (/[\s;,"\\]/.test(value)) throw new Error(`Invalid cookie value for ${name}`);
  const parts = [`${name}=${value}`];
  parts.push(`Path=${options.path ?? "/"}`);
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  if (options.sameSite) parts.push(`SameSite=${options.sameSite[0]!.toUpperCase()}${options.sameSite.slice(1)}`);
  if (options.priority) parts.push(`Priority=${options.priority[0]!.toUpperCase()}${options.priority.slice(1)}`);
  return parts.join("; ");
}

/** Run `fn` with `request`'s cookies available to `cookies()`. Returns the
 *  handler's result and the Set-Cookie values it queued. */
export async function withRequestContext<T>(
  request: Request,
  fn: () => Promise<T>,
): Promise<{ result: T; setCookies: string[] }> {
  const context: RequestContext = {
    headers: request.headers,
    cookies: parseCookieHeader(request.headers.get("cookie")),
    setCookies: [],
  };
  const result = await storage.run(context, fn);
  return { result, setCookies: context.setCookies };
}

export interface CookieStore {
  get(name: string): { name: string; value: string } | undefined;
  set(name: string, value: string, options?: CookieOptions): void;
  delete(name: string): void;
}

/** The current request's cookies. */
export async function cookies(): Promise<CookieStore> {
  const context = storage.getStore();
  if (!context) throw new Error("cookies() called outside an API request");
  return {
    get(name) {
      const value = context.cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set(name, value, options) {
      context.cookies.set(name, value);
      context.setCookies.push(serializeCookie(name, value, options));
    },
    delete(name) {
      context.cookies.delete(name);
      // Prefixed cookies are only replaced by a Set-Cookie that is itself Secure.
      const secure = name.startsWith("__Host-") || name.startsWith("__Secure-");
      context.setCookies.push(serializeCookie(name, "", { path: "/", maxAge: 0, expires: new Date(0), secure }));
    },
  };
}

/** The current request's headers (read-only). */
export async function headers(): Promise<Headers> {
  const context = storage.getStore();
  if (!context) throw new Error("headers() called outside an API request");
  return context.headers;
}

/** Attach a cookie directly to a response (replacement for NextResponse#cookies.set). */
export function setResponseCookie(response: Response, name: string, value: string, options?: CookieOptions): void {
  response.headers.append("Set-Cookie", serializeCookie(name, value, options));
}
