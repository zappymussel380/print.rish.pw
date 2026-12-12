import { beforeEach, describe, expect, it } from "bun:test";
import { insertQuotation, useTestDatabase } from "@print/db/testing";
import { markSetupDone, shouldOfferSetup } from "@/lib/setup-wizard";

beforeEach(() => {
  useTestDatabase();
});

describe("shouldOfferSetup", () => {
  it("opens the tour on a new shop's first admin visit, whatever its printer mode", async () => {
    process.env.ADVANCED_PROFILES = "0";
    expect(await shouldOfferSetup()).toBe(true);
    process.env.ADVANCED_PROFILES = "1";
    expect(await shouldOfferSetup()).toBe(true);
    delete process.env.ADVANCED_PROFILES;
  });

  it("not once it's been finished or skipped", async () => {
    await markSetupDone();
    expect(await shouldOfferSetup()).toBe(false);
  });

  it("not on a shop that already takes quotations", async () => {
    await insertQuotation({ customerName: "Asha", totalPaise: 1000, taxPaise: 0, status: "PENDING" });
    expect(await shouldOfferSetup()).toBe(false);
  });
});
