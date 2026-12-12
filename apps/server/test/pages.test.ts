import { createHash } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { FILAMENT_SLOTS } from "@print/shared";
import { insertItem, insertLiveFilaments, insertQuotation, useTestDatabase } from "@print/db/testing";
import { escapeHtml, html, raw } from "@/pages/html";
import { loadAssets } from "@/pages/assets";
import { quotationAccessCookieName } from "@/lib/quotation-access";
import { handle } from "@/server/router";

const get = (path: string, headers: Record<string, string> = {}) =>
  handle(new Request(`http://localhost${path}`, { headers }));

// Bundling and compressing every client script takes several seconds.
beforeAll(async () => {
  await loadAssets();
}, 60_000);

beforeEach(() => {
  useTestDatabase();
});

describe("html templates", () => {
  it("escapes interpolated text but not nested templates", () => {
    const name = `<script>alert("x")</script>&'`;
    const out = html`<p title="${name}">${name}${html`<b>${name}</b>`}</p>`.value;
    expect(out).toBe(
      `<p title="${escapeHtml(name)}">${escapeHtml(name)}<b>${escapeHtml(name)}</b></p>`,
    );
    expect(out).not.toContain("<script>");
  });

  it("joins arrays and drops null, undefined and booleans", () => {
    expect(html`${["a", html`<i>b</i>`]}${null}${undefined}${false}${true}${0}`.value).toBe("a<i>b</i>0");
    expect(html`${raw("<hr>")}`.value).toBe("<hr>");
  });
});

describe("public pages", () => {
  for (const path of ["/", "/pricing", "/materials", "/faq", "/contact", "/find-models", "/recent-prints", "/admin/login", "/quote", "/quote/details"]) {
    it(`renders ${path}`, async () => {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("script-src 'self'");
      const body = await response.text();
      expect(body.startsWith("<!DOCTYPE html>")).toBe(true);
      expect(body).toContain('<main id="main">');
      // Every script is an external file: the CSP allows no inline script.
      // (A JSON data block is not script.)
      expect(body).not.toMatch(/<script(?![^>]*\bsrc=)(?![^>]*type="application\/json")[^>]*>/);
    });
  }

  it("marks the current page in the main nav", async () => {
    const body = await (await get("/pricing")).text();
    expect(body).toContain('<a href="/pricing" aria-current="page">Pricing</a>');
    expect(body).not.toContain('<a href="/faq" aria-current="page">');
  });

  it("keeps the admin sign-in out of caches and search engines", async () => {
    const response = await get("/admin/login");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    expect(await response.text()).toContain('<meta name="robots" content="noindex, nofollow">');
  });

  it("answers HEAD without a body and refuses other methods", async () => {
    const head = await handle(new Request("http://localhost/pricing", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await handle(new Request("http://localhost/pricing", { method: "POST" }));
    expect(post.status).toBe(405);
  });

  it("renders an HTML 404 for unknown paths", async () => {
    const response = await get("/no-such-page");
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Nothing here");
  });
});

describe("quote builder pages", () => {
  const data = (body: string) => {
    const json = /<script type="application\/json" id="quote-data">([^<]*)<\/script>/.exec(body)?.[1];
    if (!json) throw new Error("no quote-data block");
    return JSON.parse(json) as { catalog: { materials: unknown[]; pricing: { setupFeePaise: number } }; maxModels: number };
  };

  it("says 'coming soon' until the shop has a filament on sale", async () => {
    const response = await get("/quote");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Coming soon.");
    expect(body).not.toContain("data-dropzone");
  });

  it("hands the builder the live catalog and limits", async () => {
    await insertLiveFilaments(FILAMENT_SLOTS);
    const body = await (await get("/quote")).text();
    const page = data(body);
    expect(page.catalog.materials.length).toBeGreaterThan(0);
    expect(page.maxModels).toBeGreaterThan(0);
    expect(body).toContain("data-dropzone");
    expect(body).toContain('<a href="/quote" aria-current="page">Get a quote</a>');
  });

  it("renders the checkout shell", async () => {
    const body = await (await get("/quote/details")).text();
    expect(body).toContain("data-checkout-form");
    expect(data(body).catalog.pricing.setupFeePaise).toBeGreaterThanOrEqual(0);
  });
});

describe("assets", () => {
  it("ship no zod to the browser", async () => {
    // Zod is ~65 KB gzipped; public pages import only zod-free shared modules.
    for (const path of ["/", "/contact", "/quote", "/quote/details"]) {
      const body = await (await get(path)).text();
      for (const src of [...body.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]!)) {
        const js = await (await get(src)).text();
        const imports = [...js.matchAll(/from ?"(\.\/chunk-[^"]+)"/g)].map((m) => `/assets/${m[1]!.slice(2)}`);
        for (const code of [js, ...(await Promise.all(imports.map(async (i) => (await get(i)).text())))]) {
          expect(code).not.toMatch(/\$ZodType|ZodError|invalid_type/);
        }
      }
    }
  });

  it("serves the bundled scripts the pages link, immutably", async () => {
    const body = await (await get("/")).text();
    const scripts = [...body.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]!);
    expect(scripts.length).toBeGreaterThanOrEqual(2); // theme-init + site
    for (const src of scripts) {
      const response = await get(src);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(response.headers.get("cache-control")).toContain("immutable");
    }
  });

  it("serves the stylesheet and font", async () => {
    const css = await get("/assets/site.css?v=1");
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await css.text()).toContain("--accent");
    const font = await get("/assets/fonts/inter-var.woff2");
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
  });

  it("answers /favicon.ico with the SVG icon", async () => {
    const response = await get("/favicon.ico");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(await response.text()).toContain("<svg");
  });

  it("404s an unknown asset", async () => {
    expect((await get("/assets/nope.js")).status).toBe(404);
  });
});

describe("quotation page", () => {
  const number = "RSP-2026-0001";
  const token = "a".repeat(64);

  async function seed() {
    const quotation = await insertQuotation({
      number,
      customerName: "Asha <b>",
      accessToken: `sha256:${createHash("sha256").update(token).digest("hex")}`,
      accessTokenExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
      pdfPath: `/private/${number}.pdf`,
    });
    await insertItem({ quotationId: quotation.id, quantity: 2, subtotalPaise: 24_000 });
    return quotation;
  }

  it("renders the bridge, never the quotation, without the access cookie", async () => {
    await seed();
    // A token in the query string is not a credential (only the cookie is).
    const response = await get(`/quotation/${number}?token=${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.text();
    expect(body).toContain(`data-quotation-bridge="${number}"`);
    expect(body).not.toContain("You're all set");
  });

  it("renders the bridge for an unknown quotation", async () => {
    const body = await (await get("/quotation/RSP-1999-9999")).text();
    expect(body).toContain("data-quotation-bridge");
  });

  it("renders the quotation with the access cookie", async () => {
    await seed();
    const cookie = `${quotationAccessCookieName(number)}=${token}`;
    const response = await get(`/quotation/${number}`, { cookie });
    const body = await response.text();
    expect(body).toContain("You're all set");
    expect(body).toContain(`/api/quotations/${number}/pdf`);
    expect(body).toContain("2× ");
    expect(body).toContain('<meta name="robots" content="noindex, nofollow">');
  });

  it("rejects a wrong cookie", async () => {
    await seed();
    const cookie = `${quotationAccessCookieName(number)}=${"b".repeat(64)}`;
    const body = await (await get(`/quotation/${number}`, { cookie })).text();
    expect(body).toContain("data-quotation-bridge");
  });
});
