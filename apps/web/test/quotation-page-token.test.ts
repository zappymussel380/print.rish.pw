import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { insertQuotation, useTestDatabase } from "@print/db/testing";

const mocks = vi.hoisted(() => ({ getQuotationAccessCookie: vi.fn() }));
vi.mock("@/lib/next-cookies", () => ({
  getQuotationAccessCookie: mocks.getQuotationAccessCookie,
  isAdmin: async () => false,
}));

const { default: ConfirmationPage } = await import("@/app/quotation/[number]/page");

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
});

describe("quotation query-token removal", () => {
  it("ignores a query token on the confirmation page", async () => {
    const result = await ConfirmationPage({
      params: Promise.resolve({ number }),
      searchParams: Promise.resolve({ token }),
    } as never);

    expect(result.props.number).toBe(number);
  });
});
