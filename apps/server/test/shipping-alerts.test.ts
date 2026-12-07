import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { kv } from "@print/db";
import { useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/telegram")) } as typeof import("@/lib/telegram"),
] as const;

const mocks = vi.hoisted(() => ({
  sendOperatorAlert: vi.fn(),
}));

vi.mock("@/lib/telegram", async () => ({ ...__actual[0], ...(await (() => ({
  sendOperatorAlert: mocks.sendOperatorAlert,
}))()) }));

const { fetchShipping } = await import("@/lib/shipping");

beforeEach(async () => {
  vi.clearAllMocks();
  useTestDatabase();
  // Today's upstream calls are already at the daily cap.
  await kv.kvIncrBy(`sr:calls:${new Date().toISOString().slice(0, 10)}`, 400);
});

describe("Shiprocket operational alerts", () => {
  it("returns BUSY without waiting for the daily-cap alert", async () => {
    let finishAlert: (() => void) | undefined;
    mocks.sendOperatorAlert.mockReturnValue(
      new Promise<void>((resolve) => {
        finishAlert = resolve;
      }),
    );

    const result = await fetchShipping(
      { deliveryPincode: "781001", weightGrams: 300, declaredValuePaise: 50_000 },
      { live: true, email: "api@shop.test", password: "pw", pickupPincode: "781001" },
    );

    expect(result).toEqual({ ok: false, reason: "BUSY" });
    expect(mocks.sendOperatorAlert).toHaveBeenCalledOnce();
    expect(mocks.sendOperatorAlert).toHaveBeenCalledWith(
      "shipping_daily_cap",
      "Shiprocket daily call cap reached; shipping estimates are temporarily busy.",
    );
    finishAlert?.();
  });
});

describe("an estimator that isn't set up", () => {
  it("spends nothing: no daily-cap count, no upstream call", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const result = await fetchShipping(
      { deliveryPincode: "781001", weightGrams: 300, declaredValuePaise: 50_000 },
      { live: false, email: "", password: "", pickupPincode: "781001" },
    );
    expect(result).toEqual({ ok: false, reason: "NOT_CONFIGURED" });
    // Still exactly the seeded count: this request wasn't counted.
    expect(await kv.kvGet(`sr:calls:${new Date().toISOString().slice(0, 10)}`)).toBe("400");
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
});
