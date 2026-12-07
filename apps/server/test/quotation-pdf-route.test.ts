import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { insertQuotation, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/quotation-access")) } as typeof import("@/lib/quotation-access"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
  { ...(await import("@/lib/storage")) } as typeof import("@/lib/storage"),
] as const;


const mocks = vi.hoisted(() => ({
  getQuotationAccessCookie: vi.fn(),
  isAdmin: vi.fn(),
  openPrivateFile: vi.fn(),
  rateLimit: vi.fn(),
}));



vi.mock("@/lib/api-util", async () => ({ ...__actual[0], ...(await (() => ({
  jsonError: (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status }),
}))()) }));

vi.mock("@/lib/quotation-access", async () => ({
  ...(__actual[1]),
  getQuotationAccessCookie: mocks.getQuotationAccessCookie,
}));

vi.mock("@/lib/security", async () => ({ ...__actual[2], ...(await (() => ({
  RATE_LIMITS: { pdf: { max: 30, windowSeconds: 600 } },
  clientIp: vi.fn(() => "127.0.0.1"),
  rateLimit: mocks.rateLimit,
}))()) }));

vi.mock("@/lib/session", async () => ({ ...__actual[3], ...(await (() => ({ isAdmin: mocks.isAdmin }))()) }));

vi.mock("@/lib/storage", async () => ({ ...__actual[4], ...(await (() => ({
  openPrivateFile: mocks.openPrivateFile,
  pdfPath: vi.fn((number: string) => `/private/${number}.pdf`),
}))()) }));

const { GET } = await import("@/app/api/quotations/[number]/pdf/route");

const number = "RSP-2026-0001";
const token = "a".repeat(64);
beforeEach(async () => {
  vi.clearAllMocks();
  useTestDatabase();
  await insertQuotation({
    number,
    accessToken: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    accessTokenExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    pdfPath: `/private/${number}.pdf`,
  });
  mocks.getQuotationAccessCookie.mockResolvedValue("");
  mocks.isAdmin.mockResolvedValue(false);
  mocks.rateLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  mocks.openPrivateFile.mockResolvedValue({
    handle: { createReadStream: () => Readable.from([Buffer.from("%PDF")]) },
    size: 4,
  });
});

describe("quotation query-token removal", () => {
  it("does not authorize the PDF endpoint with a query token", async () => {
    const response = await GET(
      new Request(`http://localhost/api/quotations/${number}/pdf?token=${token}`),
      { params: Promise.resolve({ number }) },
    );

    expect(response.status).toBe(404);
    expect(mocks.openPrivateFile).not.toHaveBeenCalled();
  });

  it("continues to authorize the PDF endpoint with the access cookie", async () => {
    mocks.getQuotationAccessCookie.mockResolvedValue(token);

    const response = await GET(
      new Request(`http://localhost/api/quotations/${number}/pdf`),
      { params: Promise.resolve({ number }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(await response.text()).toBe("%PDF");
    expect(mocks.openPrivateFile).toHaveBeenCalledWith(`/private/${number}.pdf`, 20 * 1024 * 1024);
  });
});
