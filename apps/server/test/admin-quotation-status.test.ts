import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { db, findQuotation, type QuotationStatus } from "@print/db";
import { insertQuotation, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@print/db")) } as typeof import("@print/db"),
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/storage")) } as typeof import("@/lib/storage"),
] as const;



const concurrent = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@print/db", async () => {
  const actual = __actual[0];
  return { ...actual, transaction: concurrent.transaction };
});
const { transaction } = __actual[0];

vi.mock("@/lib/api-util", async () => ({ ...__actual[1], ...(await (() => ({
  requireAdminApi: vi.fn(async () => null),
  readJsonBody: vi.fn(async (request: Request) => ({ ok: true, value: await request.json() })),
  jsonError: (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status }),
}))()) }));

vi.mock("@/lib/security", async () => ({ ...__actual[2], ...(await (() => ({ assertSameOrigin: vi.fn(() => true) }))()) }));
vi.mock("@/lib/storage", async () => ({ ...__actual[3], ...(await (() => ({
  modelPath: vi.fn(),
  pdfPath: vi.fn(),
  removeQuietly: vi.fn(),
  thumbPath: vi.fn(),
}))()) }));

const { PATCH } = await import("@/app/api/admin/quotations/[id]/route");


const currentStatus = async () => (await findQuotation("quote-id"))?.status;
const setStatus = (value: QuotationStatus) =>
  db().updateTable("Quotation").set({ status: value }).where("id", "=", "quote-id").execute();
const history = () =>
  db().selectFrom("StatusHistory").select(["fromStatus", "toStatus", "note"]).where("quotationId", "=", "quote-id").execute();

function request(status: string, note = ""): Request {
  return new Request("https://print.rish.pw/api/admin/quotations/quote-id", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status, note }),
  }) as Request;
}

describe("admin quotation status transitions", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    concurrent.transaction.mockImplementation(transaction);
    useTestDatabase();
    await insertQuotation({ id: "quote-id", status: "PRINTING" });
  });

  it("claims the observed status and records history in one transaction", async () => {
    const response = await PATCH(request("COMPLETED", "Print finished"), {
      params: Promise.resolve({ id: "quote-id" }),
    });

    expect(response.status).toBe(200);
    expect(await currentStatus()).toBe("COMPLETED");
    expect(await history()).toEqual([{ fromStatus: "PRINTING", toStatus: "COMPLETED", note: "Print finished" }]);
  });

  it("moves a finished quotation between finished statuses", async () => {
    await setStatus("COMPLETED");

    const response = await PATCH(request("DELIVERED"), {
      params: Promise.resolve({ id: "quote-id" }),
    });

    expect(response.status).toBe(200);
    expect(await currentStatus()).toBe("DELIVERED");
    expect(await history()).toEqual([{ fromStatus: "COMPLETED", toStatus: "DELIVERED", note: "" }]);
  });

  it.each(["PENDING", "QUOTED", "APPROVED", "PRINTING"])(
    "never reopens a finished quotation to %s",
    async (status) => {
      await setStatus("DELIVERED");

      const response = await PATCH(request(status), {
        params: Promise.resolve({ id: "quote-id" }),
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "TERMINAL_STATUS" } });
      expect(await currentStatus()).toBe("DELIVERED");
      expect(await history()).toEqual([]);
    },
  );

  it("rejects a stale concurrent transition without writing history", async () => {
    // Another admin moves it between this request's read and its claim.
    concurrent.transaction.mockImplementationOnce(async (fn: never) => {
      await setStatus("CANCELLED");
      return transaction(fn);
    });

    const response = await PATCH(request("APPROVED"), {
      params: Promise.resolve({ id: "quote-id" }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "STATUS_CONFLICT",
        message: "Quotation status changed concurrently. Refresh and try again",
      },
    });
    expect(await currentStatus()).toBe("CANCELLED");
    expect(await history()).toEqual([]);
  });
});
