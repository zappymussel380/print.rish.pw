import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
const __actual = [
  { ...(await import("@/lib/env")) } as typeof import("@/lib/env"),
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/password")) } as typeof import("@/lib/password"),
] as const;

const mocks = vi.hoisted(() => ({
  guardMutation: vi.fn(),
  reserveRateLimit: vi.fn(),
  releaseRateLimitReservation: vi.fn(),
  withLock: vi.fn(),
  compare: vi.fn(),
  createAdminSession: vi.fn(),
  hash: vi.fn(async (): Promise<string | null> => "$2b$12$test"),
}));

vi.mock("@/lib/admin-auth", () => ({ adminPasswordHash: mocks.hash }));
vi.mock("@/lib/api-util", async () => ({ ...__actual[1], ...(await (() => ({
  guardMutation: mocks.guardMutation,
  readJsonBody: async (request: Request) => ({ ok: true, value: await request.json() }),
  jsonError: (status: number, code: string, message: string, extra?: object) =>
    Response.json({ error: { code, message, ...extra } }, { status }),
}))()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[2], ...(await (() => ({
  RATE_LIMITS: {
    adminLogin: { max: 5, windowSeconds: 900 },
    adminLoginGlobal: { max: 25, windowSeconds: 900 },
  },
  reserveRateLimit: mocks.reserveRateLimit,
  releaseRateLimitReservation: mocks.releaseRateLimitReservation,
  withLock: mocks.withLock,
}))()) }));
vi.mock("@/lib/session", async () => ({ ...__actual[3], ...(await (() => ({ createAdminSession: mocks.createAdminSession }))()) }));

vi.mock("@/lib/password", () => ({ verifyPassword: mocks.compare }));

const { POST } = await import("@/app/api/admin/login/route");
const { verifyPassword: realVerify } = __actual[4];

/** Hashes made by bcryptjs (the library this server used before Bun) must keep
 *  working: ADMIN_PASSWORD_HASH is not regenerated on upgrade. */
describe("bcryptjs stored-hash compatibility", () => {
  it.each([
    "$2a$12$abcdefghijklmnopqrstuu0sDWleciW5uGBGYwxpcgAsh9WK4bWNy",
    "$2b$12$abcdefghijklmnopqrstuu0sDWleciW5uGBGYwxpcgAsh9WK4bWNy",
  ])("accepts a pre-generated %s hash", async (hash) => {
    await expect(realVerify("correct horse battery staple", hash)).resolves.toBe(true);
    await expect(realVerify("wrong horse battery staple", hash)).resolves.toBe(false);
  });
});

function loginRequest(password = "correct horse battery staple") {
  return new Request("http://localhost/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.guardMutation.mockResolvedValue(null);
  mocks.reserveRateLimit.mockResolvedValue({
    allowed: true,
    retryAfterSeconds: 0,
    member: "reservation",
  });
  mocks.releaseRateLimitReservation.mockResolvedValue(undefined);
  mocks.compare.mockResolvedValue(false);
  mocks.withLock.mockImplementation(async (_name, action: () => Promise<boolean>) =>
    action(),
  );
});

describe("POST /api/admin/login", () => {
  it("uses one IP-independent account bucket", async () => {
    await POST(loginRequest());

    expect(mocks.reserveRateLimit).toHaveBeenCalledWith("adminLoginGlobal", "all", 25, 900);
    expect(mocks.releaseRateLimitReservation).not.toHaveBeenCalled();
  });

  it("rejects before bcrypt when the global failure budget is exhausted", async () => {
    mocks.reserveRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 123 });

    const response = await POST(loginRequest());

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("123");
    expect(mocks.withLock).not.toHaveBeenCalled();
  });

  it("refunds successful password checks", async () => {
    mocks.compare.mockResolvedValue(true);

    const response = await POST(loginRequest());

    expect(response.status).toBe(200);
    expect(mocks.releaseRateLimitReservation).toHaveBeenCalledWith(
      "adminLoginGlobal",
      "all",
      "reservation",
    );
    expect(mocks.createAdminSession).toHaveBeenCalledOnce();
  });

  it("sends a shop with no admin password yet to the setup code", async () => {
    mocks.hash.mockResolvedValueOnce(null);
    const response = await POST(loginRequest());
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("SETUP_REQUIRED");
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it("refunds an attempt when the bcrypt lock is busy", async () => {
    mocks.withLock.mockResolvedValue(null);

    const response = await POST(loginRequest());

    expect(response.status).toBe(503);
    expect(mocks.releaseRateLimitReservation).toHaveBeenCalledOnce();
    expect(mocks.compare).not.toHaveBeenCalled();
  });
});
