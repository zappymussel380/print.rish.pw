/**
 * Request dispatch: /api/* matches a route from ./routes, runs its handler
 * inside the request context (cookies) and gates /api/admin; any other path is
 * a page from ../pages. Both get the same security headers.
 */
import { ADMIN_AUDIENCE, TOKEN_ISSUER, adminCookieName, isSecureRequest } from "@print/shared/session-constants";
import { compressResponse } from "../lib/compress";
import { verifyJwt } from "../lib/jwt";
import { logger, safeErrorMessage } from "../lib/logger";
import { parseCookieHeader, withRequestContext } from "./context";
import { matchPage, notFoundPage } from "../pages";
import { routes } from "./routes";

// Each route types its own params ({ id }, { number }, ...); the router fills
// them from the matched [segments], so the shape is checked per route.
type Handler = (request: Request, context: { params: Promise<any> }) => Promise<Response> | Response;
export type RouteModule = Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", Handler>>;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

interface CompiledRoute {
  segments: string[];
  load: () => Promise<RouteModule>;
  module?: RouteModule;
}

const compiled: CompiledRoute[] = routes.map(([pattern, load]) => ({ segments: pattern.split("/").slice(1), load }));

function match(pathname: string): { route: CompiledRoute; params: Record<string, string> } | null {
  const parts = pathname.split("/").slice(1);
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop(); // tolerate one trailing slash
  outer: for (const route of compiled) {
    if (route.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    for (let i = 0; i < parts.length; i++) {
      const segment = route.segments[i]!;
      const part = parts[i]!;
      if (segment.startsWith("[") && segment.endsWith("]")) {
        if (part === "") continue outer;
        try {
          params[segment.slice(1, -1)] = decodeURIComponent(part);
        } catch {
          continue outer;
        }
      } else if (segment !== part) {
        continue outer;
      }
    }
    return { route, params };
  }
  return null;
}

/** Whether this request came over HTTPS: APP_ORIGIN is https, and nginx did
 *  not mark it a direct LAN visit (DIRECT_ACCESS=1; see isSecureRequest). */
function isHttps(request: Request): boolean {
  return isSecureRequest(process.env.APP_ORIGIN, request.headers.get("x-direct-visit"));
}

async function isAdminRequest(request: Request): Promise<boolean> {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return false;
  const key = new TextEncoder().encode(secret);
  if (key.byteLength < 32) return false;
  const token = parseCookieHeader(request.headers.get("cookie")).get(adminCookieName(isHttps(request)));
  const payload = await verifyJwt<{ role?: string }>(token, key, { issuer: TOKEN_ISSUER, audience: ADMIN_AUDIENCE });
  return payload?.role === "admin";
}

function contentSecurityPolicy(secure: boolean): string {
  // No script nonce is needed: the pages load every script from /assets/ and
  // inline none.
  const frameSrc = process.env.GOOGLE_MAPS_EMBED_URL ? "https://www.google.com" : "'none'";
  return [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "connect-src 'self'",
    `frame-src ${frameSrc}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    // Only on an HTTPS visit: on a plain-HTTP LAN visit it would send every
    // asset to https:// on an address that doesn't serve it.
    ...(secure ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

/** Responses from fetch() / Response.json() may have immutable headers once
 *  sent through some paths; copy into a fresh Response when needed. */
function mutable(response: Response): Response {
  try {
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  } catch {
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
  }
}

export function withSecurityHeaders(input: Response, pathname: string, secure = isSecureRequest(process.env.APP_ORIGIN, null)): Response {
  const response = mutable(input);
  const h = response.headers;
  h.set("Content-Security-Policy", contentSecurityPolicy(secure));
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  // Browsers ignore COOP on a plain-http origin other than localhost (a home
  // network address, or a LAN visit to an HTTPS shop) and log an error on
  // every page for it.
  const appOrigin = process.env.APP_ORIGIN ?? "";
  const coop = appOrigin.startsWith("https://")
    ? secure
    : !/^http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$)/.test(appOrigin);
  if (coop) h.set("Cross-Origin-Opener-Policy", "same-origin");
  if (secure) h.set("Strict-Transport-Security", "max-age=31536000");
  if (
    pathname.startsWith("/api/admin") ||
    pathname.startsWith("/api/quotations/") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/quotation/")
  ) {
    h.set("Cache-Control", "private, no-store");
    h.set("Referrer-Policy", "no-referrer");
    h.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  } else if (!h.has("Cache-Control")) {
    h.set("Cache-Control", "no-store");
  }
  return response;
}

function jsonError(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return Response.json({ error: { code, message } }, { status, headers });
}

/** Server-rendered pages and their /assets. GET and HEAD only. */
async function handlePage(request: Request, pathname: string): Promise<Response> {
  const respond = (response: Response) => withSecurityHeaders(response, pathname, isHttps(request));
  if (request.method !== "GET" && request.method !== "HEAD") {
    return respond(new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } }));
  }
  try {
    const page = matchPage(pathname);
    const { result, setCookies } = await withRequestContext(request, async () =>
      page ? page(request) : notFoundPage(pathname),
    );
    const response = respond(result);
    for (const cookie of setCookies) response.headers.append("Set-Cookie", cookie);
    if (request.method === "HEAD") {
      return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    return response;
  } catch (error) {
    logger.error({ route: pathname, err: safeErrorMessage(error) }, "page render failed");
    return respond(
      new Response("<!DOCTYPE html><title>Error</title><p>Something went wrong. Please try again.</p>", {
        status: 500,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );
  }
}

/** Every request: dispatch, then compress text bodies for the client. */
export async function handle(request: Request): Promise<Response> {
  return compressResponse(request, await dispatch(request));
}

async function dispatch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const respond = (response: Response) => withSecurityHeaders(response, pathname, isHttps(request));

  if (!pathname.startsWith("/api/")) return handlePage(request, pathname);

  const found = match(pathname);
  if (!found) return respond(jsonError(404, "NOT_FOUND", "Not found"));

  const isAdminPath = pathname.startsWith("/api/admin");
  // The first-run claim (create the admin password with the setup code) is
  // reached before there is any admin to be.
  const isLogin = pathname === "/api/admin/login" || pathname === "/api/admin/claim";
  if (isAdminPath && !isLogin && !(await isAdminRequest(request))) {
    return respond(jsonError(401, "UNAUTHENTICATED", "Admin login required"));
  }

  const module = (found.route.module ??= await found.route.load());
  const method = request.method === "HEAD" ? "GET" : request.method;
  const handler = module[method as (typeof METHODS)[number]];
  if (!handler) {
    const allow = METHODS.filter((m) => module[m]);
    if (allow.includes("GET")) allow.push("HEAD" as never);
    return respond(jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed", { Allow: allow.join(", ") }));
  }

  try {
    const { result, setCookies } = await withRequestContext(request, async () =>
      handler(request, { params: Promise.resolve(found.params) }),
    );
    const response = respond(result);
    for (const cookie of setCookies) response.headers.append("Set-Cookie", cookie);
    if (request.method === "HEAD") {
      return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    return response;
  } catch (error) {
    logger.error({ route: pathname, method: request.method, err: safeErrorMessage(error) }, "unhandled route error");
    return respond(jsonError(500, "INTERNAL", "Something went wrong. Please try again."));
  }
}
