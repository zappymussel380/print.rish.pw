import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { all, sql, type SlicerProfileUpload } from "@print/db";
import { insertProfile, useTestDatabase } from "@print/db/testing";

const { scanProfilesFolder, syncProfilesFolder } = await import("./profile-folder.js");

let root: string;
const put = (path: string, data: object) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), JSON.stringify(data));
};
// Presets that carry what they print at/with, so flattening is the identity.
const flatten = (_k: unknown, raw: Record<string, unknown>) => raw;
const pla = { type: "filament", name: "My PLA", filament_type: ["PLA"], filament_density: ["1.24"] };
const fine = { type: "process", name: "Fine", layer_height: "0.12" };
const log = { info: vi.fn(), warn: vi.fn() };

type Row = Pick<SlicerProfileUpload, "id" | "slot" | "source" | "sourceKey" | "status">;
async function seed(rows: Row[]) {
  for (const r of rows) await insertProfile({ ...r, raw: {} });
}
async function sync() {
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const result = await syncProfilesFolder({ root, flatten, enqueue, log });
  return { result, enqueue };
}
const rows = () =>
  all<SlicerProfileUpload>(sql`SELECT * FROM "SlicerProfileUpload" ORDER BY "createdAt", rowid`);
const byId = (id: string) => rows().find((r) => r.id === id)!;
const pending = () => rows().filter((r) => r.status === "PENDING");
const keyOf = async (name: string) => (await scanProfilesFolder(root)).presets.find((p) => p.name === name)!.key;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "profiles-sync-"));
  vi.clearAllMocks();
  useTestDatabase();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("profiles folder sync", () => {
  it("queues new presets: the printer side together, each filament on its own", async () => {
    put("process/fine.json", fine);
    put("filament/pla.json", pla);
    const { result, enqueue } = await sync();
    expect(result).toEqual({ queued: 2, retired: 0, problems: 0 });
    expect(enqueue).toHaveBeenCalledTimes(2);
    const queued = pending();
    expect(queued.map((r) => r.slot).sort()).toEqual(["filament:PLA", "process:120"]);
    expect(new Set(queued.map((r) => r.batchId)).size).toBe(2);
    const plaRow = queued.find((r) => r.slot === "filament:PLA")!;
    expect(plaRow).toMatchObject({ source: "folder", originalName: "profiles/filament/pla.json", presetName: "My PLA" });
    expect(plaRow.sourceKey).toBe(await keyOf("My PLA"));
  });

  it("leaves a file that's already live alone, and doesn't re-queue one in test", async () => {
    put("filament/pla.json", pla);
    put("process/fine.json", fine);
    await seed([
      { id: "a", slot: "filament:PLA", source: "folder", sourceKey: await keyOf("My PLA"), status: "ACTIVE" },
      { id: "b", slot: "process:120", source: "folder", sourceKey: await keyOf("Fine"), status: "TESTING" },
    ]);
    const { result, enqueue } = await sync();
    expect(result.queued).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(rows().map((r) => [r.id, r.status])).toEqual([
      ["a", "ACTIVE"],
      ["b", "TESTING"],
    ]);
  });

  it("puts a slot whose file was taken out back on the installed preset", async () => {
    await seed([
      { id: "gone", slot: "filament:PETG", source: "folder", sourceKey: "filament/petg.json#x#My PETG", status: "ACTIVE" },
      { id: "mine", slot: "filament:ABS", source: "upload", sourceKey: null, status: "ACTIVE" },
    ]);
    const { result } = await sync();
    expect(result.retired).toBe(1);
    expect(byId("gone")).toMatchObject({ status: "RETIRED", checkedAt: expect.any(Date) });
    expect(byId("mine").status).toBe("ACTIVE");
  });

  it("takes a slot back from a web upload, and keeps a changed file's old preset until the new one passes", async () => {
    put("filament/pla.json", pla);
    put("process/fine.json", { ...fine, wall_loops: "3" });
    await seed([
      { id: "web", slot: "filament:PLA", source: "upload", sourceKey: null, status: "ACTIVE" },
      { id: "old", slot: "process:120", source: "folder", sourceKey: "process/fine.json#before#Fine", status: "ACTIVE" },
    ]);
    const { result } = await sync();
    expect(result).toMatchObject({ queued: 2, retired: 0 });
    // Neither live row is retired here: activation replaces them once the test passes.
    expect(byId("web").status).toBe("ACTIVE");
    expect(byId("old").status).toBe("ACTIVE");
  });

  it("reports a problem once, retries a failed test, and clears errors that no longer stand", async () => {
    put("filament/pc.json", { type: "filament", name: "My PC", filament_type: ["PC"], filament_density: ["1.2"] });
    put("filament/pla.json", pla);
    const pcKey = await keyOf("My PC");
    const plaKey = await keyOf("My PLA");

    const first = await sync();
    expect(first.result.problems).toBe(1);
    const failed = rows().filter((r) => r.status === "FAILED");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ source: "folder", sourceKey: pcKey, originalName: "profiles/filament/pc.json" });
    expect(failed[0]!.error).toMatch(/filament\/<MATERIAL>\//);

    // Second start: the PC problem is already reported; the PLA failed its
    // test before and is tried again; an error for a deleted file is cleared.
    useTestDatabase();
    await seed([
      { id: "p", slot: null, source: "folder", sourceKey: pcKey, status: "FAILED" },
      { id: "t", slot: "filament:PLA", source: "folder", sourceKey: plaKey, status: "FAILED" },
      { id: "old", slot: null, source: "folder", sourceKey: "filament/deleted.json#x#Gone", status: "FAILED" },
    ]);
    const second = await sync();
    expect(second.result.queued).toBe(1);
    expect(rows().filter((r) => r.status === "FAILED").map((r) => r.id)).toEqual(["p"]);
    expect(byId("t").status).toBe("RETIRED");
    expect(byId("old").status).toBe("RETIRED");
  });
});
