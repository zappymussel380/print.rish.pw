import { gunzipSync, brotliDecompressSync } from "node:zlib";
import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useTestDatabase } from "@print/db/testing";
import { compressResponse, isCompressible, pickEncoding, type Encoding } from "@/lib/compress";
import { assetUrl, loadAssets } from "@/pages/assets";
import { handle } from "@/server/router";

const decode = (bytes: Uint8Array, encoding: string | null): Uint8Array => {
  if (encoding === "zstd") return Bun.zstdDecompressSync(bytes);
  if (encoding === "br") return brotliDecompressSync(bytes);
  if (encoding === "gzip") return gunzipSync(bytes);
  return bytes;
};

describe("pickEncoding", () => {
  it("prefers zstd, then br, then gzip", () => {
    expect(pickEncoding("gzip, deflate, br, zstd")).toBe("zstd");
    expect(pickEncoding("gzip, deflate, br")).toBe("br");
    expect(pickEncoding("gzip")).toBe("gzip");
  });

  it("honours q=0 and the wildcard", () => {
    expect(pickEncoding("zstd;q=0, br;q=0.5, gzip")).toBe("br");
    expect(pickEncoding("*")).toBe("zstd");
    expect(pickEncoding("*;q=0.1, zstd;q=0")).toBe("br");
  });

  it("falls back to identity", () => {
    expect(pickEncoding(null)).toBeNull();
    expect(pickEncoding("")).toBeNull();
    expect(pickEncoding("identity, deflate")).toBeNull();
    expect(pickEncoding("gzip;q=0")).toBeNull();
  });
});

describe("isCompressible", () => {
  it("covers the text types and nothing already compressed", () => {
    for (const type of ["application/json;charset=utf-8", "text/html; charset=utf-8", "text/css", "text/javascript", "image/svg+xml"]) {
      expect(isCompressible(type)).toBe(true);
    }
    for (const type of ["image/webp", "image/jpeg", "font/woff2", "application/zip", "application/pdf", "model/stl", null]) {
      expect(isCompressible(type)).toBe(false);
    }
  });
});

describe("compressResponse", () => {
  const big = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item ${i}` })) });
  const req = (ae: string | null, method = "GET") => new Request("http://localhost/x", { method, headers: ae ? { "Accept-Encoding": ae } : {} });

  for (const encoding of ["zstd", "br", "gzip"] as Encoding[]) {
    it(`compresses JSON with ${encoding} and round-trips it`, async () => {
      const response = await compressResponse(req(encoding), Response.json(JSON.parse(big)));
      expect(response.headers.get("Content-Encoding")).toBe(encoding);
      expect(response.headers.get("Vary")).toContain("Accept-Encoding");
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(Number(response.headers.get("Content-Length"))).toBe(bytes.byteLength);
      expect(bytes.byteLength).toBeLessThan(big.length);
      expect(new TextDecoder().decode(decode(bytes, encoding))).toBe(big);
    });
  }

  it("leaves small, HEAD, identity, binary and already-encoded responses alone", async () => {
    const small = await compressResponse(req("zstd"), Response.json({ ok: true }));
    expect(small.headers.get("Content-Encoding")).toBeNull();
    expect(await small.json()).toEqual({ ok: true });

    expect((await compressResponse(req(null), Response.json(JSON.parse(big)))).headers.get("Content-Encoding")).toBeNull();
    expect((await compressResponse(req("zstd", "HEAD"), new Response(null, { headers: { "Content-Type": "application/json" } }))).headers.get("Content-Encoding")).toBeNull();

    const image = await compressResponse(req("zstd"), new Response(new Uint8Array(5000), { headers: { "Content-Type": "image/webp" } }));
    expect(image.headers.get("Content-Encoding")).toBeNull();
    expect(image.headers.get("Vary")).toBeNull();

    const encoded = new Response("x".repeat(5000), { headers: { "Content-Type": "text/css", "Content-Encoding": "br" } });
    expect((await compressResponse(req("zstd"), encoded)).headers.get("Content-Encoding")).toBe("br");

    const noTransform = new Response("x".repeat(5000), { headers: { "Content-Type": "text/html", "Cache-Control": "no-transform" } });
    expect((await compressResponse(req("zstd"), noTransform)).headers.get("Content-Encoding")).toBeNull();
  });
});

describe("served through the router", () => {
  // Bundling and compressing every client script takes several seconds.
  beforeAll(async () => {
    await loadAssets();
  }, 60_000);
  beforeEach(() => {
    useTestDatabase();
  });
  const get = (path: string, ae?: string) => handle(new Request(`http://localhost${path}`, { headers: ae ? { "Accept-Encoding": ae } : {} }));

  it("serves the stylesheet, scripts and SVG pre-compressed, byte-identical once decoded", async () => {
    for (const name of ["site.css", "site", "quote-builder", "favicon.svg"]) {
      const url = await assetUrl(name);
      const plain = new Uint8Array(await (await get(url)).arrayBuffer());
      for (const encoding of ["zstd", "br", "gzip"]) {
        const response = await get(url, encoding);
        expect(response.headers.get("Content-Encoding")).toBe(encoding);
        expect(response.headers.get("Vary")).toBe("Accept-Encoding");
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(Number(response.headers.get("Content-Length"))).toBe(bytes.byteLength);
        expect(decode(bytes, encoding)).toEqual(plain);
      }
    }
  });

  it("compresses pages and API JSON for clients that accept it", async () => {
    const page = await get("/", "gzip, deflate, br, zstd");
    expect(page.headers.get("Content-Encoding")).toBe("zstd");
    expect(new TextDecoder().decode(decode(new Uint8Array(await page.arrayBuffer()), "zstd"))).toContain("<!DOCTYPE html>");

    const plain = await get("/");
    expect(plain.headers.get("Content-Encoding")).toBeNull();
    expect(plain.headers.get("Vary")).toContain("Accept-Encoding");
  });

  it("does not compress fonts", async () => {
    const response = await get("/assets/fonts/inter-var.woff2", "zstd");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Encoding")).toBeNull();
  });
});
