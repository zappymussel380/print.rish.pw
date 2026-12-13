import { beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "@print/shared/test-vi";
import { useTestDatabase } from "@print/db/testing";

const root = mkdtempSync(join(tmpdir(), "shop-backup-routes-"));
process.env.SESSION_SECRET = "test-secret-please-ignore-0123456789abcdef";
process.env.UPLOAD_DIR = join(root, "uploads");
process.env.PDF_DIR = join(root, "pdfs");
process.env.DATABASE_PATH = join(root, "db", "print.sqlite");
const PASSWORD = "correct horse battery staple";
process.env.ADMIN_PASSWORD_HASH = await Bun.password.hash(PASSWORD, { algorithm: "bcrypt", cost: 12 });

const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
] as const;
const state = vi.hoisted(() => ({ admin: true, unlocked: false }));
vi.mock("@/lib/api-util", async () => ({
  ...__actual[0],
  requireAdminApi: async () => (state.admin ? null : Response.json({ error: { code: "UNAUTHENTICATED" } }, { status: 401 })),
}));
vi.mock("@/lib/session", async () => ({ ...__actual[1], hasBackupUnlock: async () => state.unlocked }));
vi.mock("@/lib/security", async () => ({ ...__actual[2], assertSameOrigin: () => true }));

const download = await import("@/app/api/admin/backup/download/route");
const restore = await import("@/app/api/admin/backup/restore/route");
const unlock = await import("@/app/api/admin/backup/unlock/route");
const { withRequestContext } = await import("@/server/context");
const { routes } = await import("@/server/routes");

const get = (query: string) => download.GET(new Request(`http://shop.test/api/admin/backup/download?${query}`));
const put = (query: string, body: BodyInit) =>
  restore.PUT(new Request(`http://shop.test/api/admin/backup/restore?${query}`, { method: "PUT", body }));

describe("backup routes", () => {
  beforeEach(() => {
    useTestDatabase();
    state.admin = true;
    state.unlocked = false;
  });

  it("are all registered", () => {
    const paths = routes.map(([path]) => path);
    for (const p of ["download", "restore", "summary", "unlock"]) expect(paths).toContain(`/api/admin/backup/${p}`);
  });

  it("need an admin", async () => {
    state.admin = false;
    expect((await get("parts=settings")).status).toBe(401);
    expect((await put("kind=settings", "{}")).status).toBe(401);
  });

  it("download settings and presets without the password again", async () => {
    const res = await get("parts=settings&sections=pricing");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/-settings-\d{4}-\d{2}-\d{2}\.json"$/);
    expect((await res.json()).format).toBe("print-shop-settings");
  });

  it("ask for the password again for the database and the files", async () => {
    for (const parts of ["database", "files", "all", "settings,files"]) {
      const res = await get(`parts=${parts}`);
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("UNLOCK_REQUIRED");
    }
    expect((await put("kind=database", "SQLite format 3\0")).status).toBe(403);
    expect((await put("kind=archive&parts=files", "x")).status).toBe(403);
    // Settings alone from a bundle don't.
    expect((await put("kind=archive&parts=settings", "x")).status).toBe(422);
  });

  it("stream a bundle once unlocked", async () => {
    state.unlocked = true;
    const res = await get("parts=all");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/x-tar");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(0, 13))).toBe("manifest.json");
  });

  it("refuse an unknown kind and a broken file", async () => {
    expect((await put("kind=weird", "x")).status).toBe(422);
    const res = await put("kind=archive&parts=settings", "not a tar at all".repeat(64));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("BAD_BACKUP");
  });

  it("unlock only with the right password, as a cookie scoped to the backup API", async () => {
    const attempt = async (password: string) => {
      const request = new Request("http://shop.test/api/admin/backup/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Real-IP": "203.0.113.9" },
        body: JSON.stringify({ password }),
      });
      return withRequestContext(request, () => unlock.POST(request));
    };
    const wrong = await attempt("not the password");
    expect(wrong.result.status).toBe(401);
    expect(wrong.setCookies).toEqual([]);
    const right = await attempt(PASSWORD);
    expect(right.result.status).toBe(200);
    expect((await right.result.json()).expiresInSeconds).toBe(900);
    expect(right.setCookies.length).toBe(1);
    expect(right.setCookies[0]).toMatch(/^(__Secure-)?rsp_backup=.+; .*Path=\/api\/admin\/backup/);
    expect(right.setCookies[0]).toMatch(/HttpOnly/);
  });
});
