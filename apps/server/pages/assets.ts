/**
 * Static assets for the server-rendered pages, all under /assets/.
 *
 *  - Client scripts (./client/*.ts) are bundled by Bun.build once, in memory,
 *    when the server starts: no build step in the image, no files written.
 *    Their URLs carry a content hash and are cached as immutable.
 *  - Files in ./public (stylesheet, font, favicon) are read once and served
 *    with a `?v=<hash>` cache buster in the URLs the pages emit. In
 *    production the stylesheet is minified by Bun.build first.
 *  - Every text asset is compressed once, at the best level, as zstd, br and
 *    gzip; each request gets the best variant its Accept-Encoding allows.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { compress, isCompressible, pickEncoding, type Encoding } from "../lib/compress";

const ROOT = path.join(import.meta.dir, "..");
const CLIENT_DIR = path.join(ROOT, "client");
const PUBLIC_DIR = path.join(ROOT, "public");

/** Module entry points under ./client, by name. theme-init is the one classic
 *  (blocking, non-module) script: it has to run before first paint. */
const MODULE_ENTRIES = ["site", "contact", "showcase", "quotation", "login", "quote-builder", "quote-details", "admin-dashboard", "admin-filament", "admin-site", "admin-prints", "admin-settings"] as const;
export type ClientEntry = (typeof MODULE_ENTRIES)[number];

interface Asset {
  body: Uint8Array<ArrayBuffer>;
  type: string;
  immutable: boolean;
  /** Pre-compressed variants; only those smaller than the original. */
  encoded: Partial<Record<Encoding, Uint8Array<ArrayBuffer>>>;
}

function makeAsset(body: Uint8Array<ArrayBuffer>, type: string, immutable: boolean): Asset {
  const encoded: Asset["encoded"] = {};
  if (isCompressible(type) && body.byteLength > 256) {
    for (const encoding of ["zstd", "br", "gzip"] as const) {
      const variant = compress(body, encoding, true);
      if (variant.byteLength < body.byteLength) encoded[encoding] = variant;
    }
  }
  return { body, type, immutable, encoded };
}

/** Minify a stylesheet (production only). Absolute /assets/ URLs inside it
 *  stay as they are. */
async function minifyCss(file: string): Promise<Uint8Array<ArrayBuffer>> {
  const result = await Bun.build({
    entrypoints: [file],
    minify: true,
    external: ["/assets/*"],
    // Bun's default since 1.5 is Safari 16.4 / Chrome 111, whose media range
    // syntax older phones ignore, losing the responsive layout.
    cssTarget: ["chrome80", "edge80", "firefox78", "safari14"],
  });
  const output = result.outputs[0];
  if (!result.success || !output) throw new AggregateError(result.logs, `minifying ${file} failed`);
  return new Uint8Array(await output.arrayBuffer());
}

interface AssetTable {
  files: Map<string, Asset>;
  /** Public URL per entry / public file. */
  urls: Map<string, string>;
}

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

const shortHash = (body: Uint8Array) => createHash("sha256").update(body).digest("hex").slice(0, 12);

async function build(): Promise<AssetTable> {
  const files = new Map<string, Asset>();
  const urls = new Map<string, string>();
  const minify = process.env.NODE_ENV === "production";

  const modules = await Bun.build({
    entrypoints: MODULE_ENTRIES.map((name) => path.join(CLIENT_DIR, `${name}.ts`)),
    target: "browser",
    format: "esm",
    splitting: true,
    minify,
    naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" },
  });
  const classic = await Bun.build({
    entrypoints: [path.join(CLIENT_DIR, "theme-init.ts")],
    target: "browser",
    format: "iife",
    minify,
    naming: "[name]-[hash].[ext]",
  });
  for (const result of [modules, classic]) {
    if (!result.success) throw new AggregateError(result.logs, "client bundle failed");
    for (const output of result.outputs) {
      const name = path.basename(output.path);
      files.set(`/assets/${name}`, makeAsset(new Uint8Array(await output.arrayBuffer()), TYPES[path.extname(name)] ?? "application/octet-stream", true));
      if (output.kind === "entry-point") urls.set(name.replace(/-[a-z0-9]+\.js$/, ""), `/assets/${name}`);
    }
  }

  async function addPublic(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await addPublic(full, `${rel}/`);
        continue;
      }
      const body = minify && entry.name.endsWith(".css") ? await minifyCss(full) : new Uint8Array(await readFile(full));
      files.set(`/assets/${rel}`, makeAsset(body, TYPES[path.extname(entry.name)] ?? "application/octet-stream", false));
      urls.set(rel, `/assets/${rel}?v=${shortHash(body)}`);
    }
  }
  await addPublic(PUBLIC_DIR, "");
  return { files, urls };
}

let table: Promise<AssetTable> | null = null;

/** Build (once) and return the asset table. Call at startup to warm it. */
export function loadAssets(): Promise<AssetTable> {
  table ??= build().catch((error: unknown) => {
    table = null; // let the next request retry rather than caching a failure
    throw error;
  });
  return table;
}

/** URL of a client entry ("site") or public file ("site.css"). */
export async function assetUrl(name: ClientEntry | "theme-init" | (string & {})): Promise<string> {
  const url = (await loadAssets()).urls.get(name);
  if (!url) throw new Error(`Unknown asset ${name}`);
  return url;
}

export async function serveAsset(request: Request, pathname: string): Promise<Response> {
  const asset = (await loadAssets()).files.get(pathname);
  if (!asset) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const versioned = asset.immutable || new URL(request.url).searchParams.has("v");
  const encoding = pickEncoding(request.headers.get("Accept-Encoding"));
  const variant = encoding ? asset.encoded[encoding] : undefined;
  const body = variant ?? asset.body;
  const headers: Record<string, string> = {
    "Content-Type": asset.type,
    "Content-Length": String(body.byteLength),
    // Hashed URLs never change; the unversioned font URL inside site.css
    // may, so it revalidates daily.
    "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=86400",
  };
  if (variant) headers["Content-Encoding"] = encoding!;
  if (Object.keys(asset.encoded).length) headers["Vary"] = "Accept-Encoding";
  return new Response(request.method === "HEAD" ? null : body, { headers });
}
