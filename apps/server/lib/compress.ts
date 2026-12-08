/**
 * Response compression, done here because the compose nginx image has no zstd
 * module and the edge only gzips HTML.
 *
 * zstd is preferred; br and gzip are the fallbacks for browsers that do not
 * advertise it (Safari), and identity for clients that send nothing.
 */
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export type Encoding = "zstd" | "br" | "gzip";
const PREFERENCE: Encoding[] = ["zstd", "br", "gzip"];

/** Bodies smaller than this are sent as they are: the framing overhead and
 *  CPU cost outweigh the bytes saved. */
export const MIN_COMPRESS_BYTES = 1024;

/** Media types worth compressing (text formats). Images, fonts, archives and
 *  PDFs are already compressed. */
export function isCompressible(contentType: string | null): boolean {
  if (!contentType) return false;
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  return (
    type === "application/json" ||
    type === "text/html" ||
    type === "text/css" ||
    type === "text/javascript" ||
    type === "application/javascript" ||
    type === "image/svg+xml"
  );
}

/** The best encoding the client accepts, or null for identity. */
export function pickEncoding(acceptEncoding: string | null): Encoding | null {
  if (!acceptEncoding) return null;
  const q = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    let weight = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key === "q") weight = Number(value);
    }
    q.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const wildcard = q.get("*");
  for (const encoding of PREFERENCE) {
    const weight = q.get(encoding) ?? wildcard ?? 0;
    if (weight > 0) return encoding;
  }
  return null;
}

/** Compress with the given encoding. `best` is for assets compressed once at
 *  startup; the default is a fast level for per-request bodies. */
export function compress(body: Uint8Array, encoding: Encoding, best = false): Uint8Array<ArrayBuffer> {
  switch (encoding) {
    case "zstd":
      return new Uint8Array(Bun.zstdCompressSync(body, { level: best ? 19 : 3 }));
    case "br":
      return new Uint8Array(brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: best ? 11 : 4 } }));
    case "gzip":
      return new Uint8Array(gzipSync(body, { level: best ? 9 : 6 }));
  }
}

function addVary(headers: Headers): void {
  const vary = headers.get("Vary");
  if (!vary) headers.set("Vary", "Accept-Encoding");
  else if (!/(^|,)\s*accept-encoding\s*(,|$)/i.test(vary)) headers.set("Vary", `${vary}, Accept-Encoding`);
}

/** Compress a finished response for this request when that is worthwhile.
 *  Leaves alone: HEAD, bodiless statuses, partial content, responses already
 *  encoded, `no-transform`, non-text types, and small bodies. */
export async function compressResponse(request: Request, response: Response): Promise<Response> {
  const headers = response.headers;
  if (!isCompressible(headers.get("Content-Type"))) return response;
  if (headers.has("Content-Encoding")) return response;
  addVary(headers);
  if (
    request.method === "HEAD" ||
    !response.body ||
    response.status < 200 ||
    response.status === 204 ||
    response.status === 206 ||
    response.status === 304 ||
    headers.has("Content-Range") ||
    /no-transform/i.test(headers.get("Cache-Control") ?? "")
  ) {
    return response;
  }
  const encoding = pickEncoding(request.headers.get("Accept-Encoding"));
  if (!encoding) return response;
  const declared = Number(headers.get("Content-Length") ?? NaN);
  if (declared < MIN_COMPRESS_BYTES) return response;

  const body = new Uint8Array(await response.arrayBuffer());
  const out = new Headers(headers);
  if (body.byteLength < MIN_COMPRESS_BYTES) {
    return new Response(body, { status: response.status, statusText: response.statusText, headers: out });
  }
  const encoded = compress(body, encoding);
  out.set("Content-Encoding", encoding);
  out.set("Content-Length", String(encoded.byteLength));
  return new Response(encoded, { status: response.status, statusText: response.statusText, headers: out });
}
