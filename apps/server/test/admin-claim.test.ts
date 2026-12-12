import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { useTestDatabase } from "@print/db/testing";

// First run: the shop has no admin password; the visitor who has the setup
// code from the container log creates it. Real admin-auth and database.

const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
] as const;
const mocks = vi.hoisted(() => ({ createAdminSession: vi.fn(), reserveRateLimit: vi.fn() }));

vi.mock("@/lib/api-util", async () => ({ ...__actual[0], guardMutation: async () => null }));
vi.mock("@/lib/security", async () => ({ ...__actual[1], reserveRateLimit: mocks.reserveRateLimit }));
vi.mock("@/lib/session", async () => ({ ...__actual[2], createAdminSession: mocks.createAdminSession }));

process.env.SETUP_CODE = "AB12-CD34";
delete process.env.ADMIN_PASSWORD;
delete process.env.ADMIN_PASSWORD_HASH;
const { POST } = await import("@/app/api/admin/claim/route");
const { adminPasswordHash, adminSetupOpen } = await import("@/lib/admin-auth");

const claim = (body: object) =>
  POST(new Request("http://localhost/api/admin/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

beforeEach(() => {
  useTestDatabase();
  vi.clearAllMocks();
  mocks.reserveRateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
});

describe("POST /api/admin/claim", () => {
  it("creates the admin password with the right code, and signs in", async () => {
    expect(await adminSetupOpen()).toBe(true);
    const res = await claim({ code: " ab12-cd34 ", password: "a long admin password" });
    expect(res.status).toBe(200);
    expect(mocks.createAdminSession).toHaveBeenCalledTimes(1);
    const hash = await adminPasswordHash();
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(await Bun.password.verify("a long admin password", hash!)).toBe(true);
    expect(await adminSetupOpen()).toBe(false);
  });

  it("refuses a wrong code, and a short password", async () => {
    expect(await code(await claim({ code: "AB12-CD35", password: "a long admin password" }))).toBe("INVALID_SETUP_CODE");
    expect(await code(await claim({ code: "AB12-CD34", password: "short" }))).toBe("WEAK_PASSWORD");
    expect(await code(await claim({ code: "AB12-CD34", password: "nine char" }))).toBe("WEAK_PASSWORD");
    expect(await adminPasswordHash()).toBeNull();
    expect(mocks.createAdminSession).not.toHaveBeenCalled();
  });

  it("accepts a password of 10 characters", async () => {
    expect((await claim({ code: "AB12-CD34", password: "ten chars!" })).status).toBe(200);
    expect(await adminPasswordHash()).toMatch(/^\$2[aby]\$12\$/);
  });

  it("is closed once a password exists, even with the code", async () => {
    await claim({ code: "AB12-CD34", password: "a long admin password" });
    const again = await claim({ code: "AB12-CD34", password: "someone else's password" });
    expect(again.status).toBe(409);
    expect(await code(again)).toBe("ALREADY_SET_UP");
    expect(await Bun.password.verify("a long admin password", (await adminPasswordHash())!)).toBe(true);
  });

  it("counts guesses against the shared budget", async () => {
    mocks.reserveRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    expect((await claim({ code: "AB12-CD34", password: "a long admin password" })).status).toBe(429);
    expect(await adminPasswordHash()).toBeNull();
  });

  it("is never open without a setup code", async () => {
    process.env.SETUP_CODE = "";
    expect(await code(await claim({ code: "", password: "a long admin password" }))).toBe("INVALID_SETUP_CODE");
    process.env.SETUP_CODE = "AB12-CD34";
  });
});

describe("adminPasswordHash", () => {
  it("is the environment's when set there", async () => {
    process.env.ADMIN_PASSWORD_HASH = `$2b$12$${"a".repeat(53)}`;
    expect(await adminPasswordHash()).toBe(`$2b$12$${"a".repeat(53)}`);
    delete process.env.ADMIN_PASSWORD_HASH;
  });
});
