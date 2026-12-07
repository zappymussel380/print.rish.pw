import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
const __actual = [
  { ...(await import("@print/db")) } as typeof import("@print/db"),
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/shipping-settings")) } as typeof import("@/lib/shipping-settings"),
] as const;

const mocks = vi.hoisted(() => ({
  getQuoteSessionId: vi.fn(),
  rateLimit: vi.fn(),
  readJsonBody: vi.fn(),
  findSessionModel: vi.fn(),
  getShippingConfig: vi.fn(),
}));

vi.mock("@print/db", async () => {
  const actual = __actual[0];
  return { ...actual, findSessionModel: mocks.findSessionModel };
});
vi.mock("@/lib/api-util", async () => {
  const actual = __actual[1];
  return { ...actual, readJsonBody: mocks.readJsonBody };
});
vi.mock("@/lib/security", async () => {
  const actual = __actual[2];
  return { ...actual, assertSameOrigin: () => true, clientIp: () => "127.0.0.1", rateLimit: mocks.rateLimit };
});
vi.mock("@/lib/session", async () => ({ ...__actual[3], ...(await (() => ({ getQuoteSessionId: mocks.getQuoteSessionId }))()) }));
vi.mock("@/lib/shipping-settings", async () => ({ ...__actual[4], ...(await (() => ({
  getShippingConfig: mocks.getShippingConfig,
}))()) }));

const { POST } = await import("@/app/api/shipping/route");

const fakeReq = () => ({ headers: new Headers() }) as unknown as Request;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getQuoteSessionId.mockResolvedValue("11111111-1111-4111-8111-111111111111");
  mocks.rateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  mocks.findSessionModel.mockResolvedValue(null);
  mocks.getShippingConfig.mockResolvedValue({ live: true, email: "api@shop.test", password: "pw", pickupPincode: "781001" });
});

describe("POST /api/shipping pincode validation", () => {
  it("rejects a malformed pincode before touching the database", async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: true, value: { deliveryPincode: "78100", items: [] } });

    const res = await POST(fakeReq());

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "BAD_PINCODE" } });
    expect(mocks.findSessionModel).not.toHaveBeenCalled();
  });

  it("rejects a missing pincode the same way", async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: true, value: { items: [] } });

    const res = await POST(fakeReq());

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "BAD_PINCODE" } });
  });

  it("rejects non-digits rather than passing them upstream", async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: true, value: { deliveryPincode: "78a001", items: [] } });

    const res = await POST(fakeReq());

    expect(res.status).toBe(400);
    expect(mocks.findSessionModel).not.toHaveBeenCalled();
  });

  it("gets past the pincode gate on a well-formed one", async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: true, value: { deliveryPincode: "781001", items: [] } });

    const res = await POST(fakeReq());

    // No priced models in this session, so the next gate answers — which is
    // exactly what proves the pincode itself was accepted.
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "NO_SLICE" } });
  });
});

describe("POST /api/shipping when the shop hasn't set shipping up", () => {
  it("answers 503 before the session, rate limits or body", async () => {
    mocks.getShippingConfig.mockResolvedValue({ live: false, email: "", password: "", pickupPincode: "781001" });
    const res = await POST(fakeReq());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "NOT_CONFIGURED" } });
    expect(mocks.getQuoteSessionId).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.readJsonBody).not.toHaveBeenCalled();
  });
});
