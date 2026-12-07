import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/storage")) } as typeof import("@/lib/storage"),
] as const;

const storage = vi.hoisted(() => ({
  openPrivateFile: vi.fn(),
  readPrivateFile: vi.fn(),
  removeQuietly: vi.fn(),
}));

vi.mock("@/lib/storage", async () => ({ ...__actual[0], ...(await (() => ({
  thumbPath: (id: string) => `/data/uploads/thumbs/${id}.png`,
  openPrivateFile: storage.openPrivateFile,
  readPrivateFile: storage.readPrivateFile,
  removeQuietly: storage.removeQuietly,
}))()) }));

const { readThumbPng } = await import("@/lib/thumbs");

const MODEL_ID = "11111111-1111-4111-8111-111111111111";

describe("readThumbPng", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTestDatabase();
  });

  it("returns the PNG bytes of an owned thumbnail", async () => {
    storage.openPrivateFile.mockResolvedValue({ handle: { close: vi.fn() } });
    storage.readPrivateFile.mockResolvedValue(Buffer.from("png-bytes"));

    const png = await readThumbPng(MODEL_ID, "a".repeat(64), `/data/uploads/thumbs/${MODEL_ID}.png`);
    expect(png).toEqual(Buffer.from("png-bytes"));
  });

  it("returns null when no thumbnail can be resolved", async () => {
    storage.openPrivateFile.mockRejectedValue(new Error("ENOENT"));

    expect(await readThumbPng(MODEL_ID, "a".repeat(64), null)).toBeNull();
  });

  it("returns null when reading the resolved file fails", async () => {
    storage.openPrivateFile.mockResolvedValue({ handle: { close: vi.fn() } });
    storage.readPrivateFile.mockRejectedValue(new Error("EIO"));

    expect(
      await readThumbPng(MODEL_ID, "a".repeat(64), `/data/uploads/thumbs/${MODEL_ID}.png`),
    ).toBeNull();
  });
});
