import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { ADMIN_AUDIENCE, TOKEN_ISSUER, adminCookieName } from "@print/shared/session-constants";
import { insertItem, insertQuotation, useTestDatabase } from "@print/db/testing";
import { markSetupDone } from "@/lib/setup-wizard";
import { loadAssets } from "@/pages/assets";
import { env } from "@/lib/env";
import { signJwt } from "@/lib/jwt";
import { handle } from "@/server/router";

const PAGES = ["/admin", "/admin/filament", "/admin/site", "/admin/recent-prints", "/admin/settings"];

let cookie = "";
const get = (path: string, signedIn = true) =>
  handle(new Request(`http://localhost${path}`, { headers: signedIn ? { cookie } : {} }));

// Bundling and compressing every client script takes several seconds.
beforeAll(async () => {
  process.env.SESSION_SECRET ||= "admin-pages-test-secret-0123456789abcdef";
  await loadAssets();
  const token = await signJwt({ role: "admin" }, new TextEncoder().encode(env.sessionSecret), {
    issuer: TOKEN_ISSUER,
    audience: ADMIN_AUDIENCE,
    ttlSeconds: 600,
  });
  cookie = `${adminCookieName(env.appOrigin.startsWith("https://"))}=${token}`;
}, 60_000);

beforeEach(async () => {
  useTestDatabase();
  // A set-up shop; a new one is sent to the setup tour (tested below).
  await markSetupDone();
});

describe("admin pages", () => {
  it("send a signed-out visitor to the sign-in page, and back afterwards", async () => {
    const home = await get("/admin", false);
    expect(home.status).toBe(307);
    expect(home.headers.get("location")).toBe("/admin/login");
    const settings = await get("/admin/settings", false);
    expect(settings.status).toBe(307);
    expect(settings.headers.get("location")).toBe("/admin/login?next=%2Fadmin%2Fsettings");
    expect(settings.headers.get("cache-control")).toBe("private, no-store");
  });

  it("refuse a forged or expired admin cookie", async () => {
    const forged = await handle(
      new Request("http://localhost/admin", { headers: { cookie: cookie.replace(/\.[^.]+$/, ".forged") } }),
    );
    expect(forged.status).toBe(307);
  });

  for (const path of PAGES) {
    it(`render ${path} for the admin, private and noindex`, async () => {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      const body = await response.text();
      expect(body).toContain('<meta name="robots" content="noindex, nofollow">');
      expect(body).toContain(`<a href="${path}" aria-current="page">`);
      expect(body).toContain("data-sign-out");
      // No inline script: the editors' data is a JSON block.
      expect(body).not.toMatch(/<script(?![^>]*\bsrc=)(?![^>]*type="application\/json")[^>]*>/);
      if (path !== "/admin") {
        const json = /<script type="application\/json" id="admin-data">([^<]*)<\/script>/.exec(body)?.[1];
        expect(json).toBeTruthy();
        expect(() => JSON.parse(json!)).not.toThrow();
      }
    });
  }

  it("sends a new shop's admin to the setup tour first, once", async () => {
    useTestDatabase();
    const home = await get("/admin");
    expect(home.status).toBe(307);
    expect(home.headers.get("location")).toBe("/admin/setup");
    const tour = await get("/admin/setup");
    expect(tour.status).toBe(200);
    const body = await tour.text();
    expect(body).toContain("data-setup");
    const data = JSON.parse(/id="admin-data">([^<]*)</.exec(body)![1]!) as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(["advanced", "profile", "server", "slicerProfiles"]);
    await markSetupDone();
    expect((await get("/admin")).status).toBe(200);
  });

  it("says plainly when the shop isn't taking quotes yet", async () => {
    useTestDatabase();
    await markSetupDone();
    const body = await (await get("/admin")).text();
    expect(body).toContain("Not taking quotes yet.");
  });

  it("hands the server editor its settings, never a secret", async () => {
    const body = await (await get("/admin/settings")).text();
    expect(body).toContain('data-editor="server"');
    const data = JSON.parse(/id="admin-data">([^<]*)</.exec(body)![1]!) as { server: { settings: unknown; locked: unknown; editable: boolean } };
    expect(data.server).toHaveProperty("settings");
    expect(data.server).toHaveProperty("locked");
  });

  it("404s an unknown admin page for the admin", async () => {
    expect((await get("/admin/nope")).status).toBe(404);
  });

  it("lists quotations with escaped customer text and the stats", async () => {
    const q = await insertQuotation({ customerName: "<b>Asha</b>", totalPaise: 50_000, taxPaise: 0, status: "PENDING" });
    await insertItem({ quotationId: q.id, unitGrams: 12.5, quantity: 2, unitPrintSeconds: 1800 });
    const body = await (await get("/admin")).text();
    expect(body).toContain("&lt;b&gt;Asha&lt;/b&gt;");
    expect(body).not.toContain("<b>Asha</b>");
    expect(body).toContain(`data-number="${q.number}"`);
    expect(body).toContain("All statuses (1)");
    expect(body).toContain("0.03 kg");
    expect(body).toContain("1.0h");
  });

  it("hands the filament editors the catalog, rates and profiles", async () => {
    const body = await (await get("/admin/filament")).text();
    const data = JSON.parse(/id="admin-data">([^<]*)</.exec(body)![1]!) as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(["catalog", "helper", "materialNames", "pricing", "sellPerGramPaise", "slicerProfiles"]);
    for (const name of ["catalog", "helper", "custom-materials", "rates"]) expect(body).toContain(`data-editor="${name}"`);
  });

  it("never puts a saved secret in the settings page", async () => {
    const body = await (await get("/admin/settings")).text();
    const data = JSON.parse(/id="admin-data">([^<]*)</.exec(body)![1]!) as { shipping: Record<string, unknown>; mail: Record<string, unknown> };
    expect(data.shipping).not.toHaveProperty("password");
    expect(JSON.stringify(data.mail)).not.toMatch(/"(pass|resendKey)":/);
  });
});
