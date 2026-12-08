import { describe, expect, it } from "bun:test";
import { fitWithin, renamed } from "@/client/admin/shrink-photo";

describe("fitWithin", () => {
  it("scales a portrait phone photo to the max edge, keeping the aspect ratio", () => {
    expect(fitWithin(1440, 2560, 1600)).toEqual({ width: 900, height: 1600 });
  });

  it("scales landscape by its width", () => {
    expect(fitWithin(4000, 3000, 1600)).toEqual({ width: 1600, height: 1200 });
  });

  it("leaves a photo that already fits alone", () => {
    expect(fitWithin(1200, 1600, 1600)).toEqual({ width: 1200, height: 1600 });
    expect(fitWithin(640, 480, 1600)).toEqual({ width: 640, height: 480 });
  });

  it("never rounds a side down to zero", () => {
    expect(fitWithin(10000, 2, 1600)).toEqual({ width: 1600, height: 1 });
  });
});

describe("renamed", () => {
  it("swaps the extension for the encoded format", () => {
    expect(renamed("IMG_2041.JPG", "webp")).toBe("IMG_2041.webp");
    expect(renamed("benchy.final.png", "jpg")).toBe("benchy.final.jpg");
    expect(renamed("noext", "webp")).toBe("noext.webp");
    expect(renamed(".png", "webp")).toBe("photo.webp");
  });
});
