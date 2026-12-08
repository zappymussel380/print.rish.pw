import { describe, expect, it } from "bun:test";
import { RECENT_PRINT_PHOTO_EXTS } from "@print/shared";
import { showcasePath } from "@/lib/storage";

const id = "0a7d0572-caa0-41a5-855d-66e178aee2be";

describe("showcasePath", () => {
  it("accepts every photo format the showcase stores", () => {
    for (const ext of RECENT_PRINT_PHOTO_EXTS) expect(showcasePath(id, ext).endsWith(`/showcase/${id}.${ext}`)).toBe(true);
  });

  it("refuses other extensions and non-UUID ids", () => {
    expect(() => showcasePath(id, "gif")).toThrow();
    expect(() => showcasePath("../etc/passwd", "webp")).toThrow();
  });
});
