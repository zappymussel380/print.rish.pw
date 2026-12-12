import { beforeEach, describe, expect, it } from "bun:test";
import { insertLiveFilaments, useTestDatabase } from "@print/db/testing";
import { shopReady, shopSetupGaps } from "@/lib/printer";

// No material has a built-in preset: a shop quotes only once its printer is
// set up (here the preloaded test printer) and one of the owner's filament
// presets is live.

beforeEach(() => {
  useTestDatabase();
});

describe("shopReady", () => {
  it("needs a material on sale even with a printer: none has a built-in preset", async () => {
    expect(await shopSetupGaps()).toEqual({ printer: false, material: true });
    expect(await shopReady()).toBe(false);
  });

  it("opens once a filament preset of the owner's is live", async () => {
    await insertLiveFilaments(["filament:PLA"]);
    expect(await shopSetupGaps()).toEqual({ printer: false, material: false });
    expect(await shopReady()).toBe(true);
  });
});
