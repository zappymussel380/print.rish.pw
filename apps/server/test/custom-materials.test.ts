import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { getSetting, putSetting } from "@print/db";
import { insertProfile, settingsSnapshot, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
] as const;

const apiUtil = vi.hoisted(() => ({
  requireAdminApi: vi.fn(async (): Promise<Response | null> => null),
  jsonError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
  readJsonBody: vi.fn(),
}));

vi.mock("@/lib/api-util", async () => ({ ...__actual[0], ...(await (() => apiUtil)()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[1], ...(await (() => ({ assertSameOrigin: () => true }))()) }));

const catalogRoute = await import("@/app/api/admin/catalog/route");
const namesRoute = await import("@/app/api/admin/custom-materials/route");
const siteRoute = await import("@/app/api/admin/site/route");
const { getCatalogAvailability } = await import("@/lib/catalog-availability");

const req = () => ({}) as unknown as Request;
const body = (value: unknown) => apiUtil.readJsonBody.mockResolvedValueOnce({ ok: true, value });
const error = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

// The stored availability blob; `unchanged()` proves a request wrote nothing.
let seeded: Awaited<ReturnType<typeof settingsSnapshot>> = [];
async function seed(value: unknown) {
  await putSetting("catalogAvailability", value);
  seeded = await settingsSnapshot();
}
const stored = () => getSetting("catalogAvailability");
const unchanged = async () => expect(await settingsSnapshot()).toEqual(seeded);
const liveSlot = (slot: string) => insertProfile({ slot, status: "ACTIVE", raw: {} });

beforeEach(async () => {
  useTestDatabase();
  await seed({ materials: { PLA: true, PETG: true } });
});

describe("naming the shop's own materials", () => {
  it("saves a tidied name without touching availability or colours", async () => {
    body({ names: { OTHER_1: "  ABS   CF " } });
    const res = await namesRoute.PUT(req());
    expect(res.status).toBe(200);
    expect(await stored()).toMatchObject({ customMaterials: { OTHER_1: { name: "ABS CF" } }, materials: { PLA: true, PETG: true } });
    const pub = (await res.json()) as { materials: { id: string; name: string; setup?: object }[] };
    expect(pub.materials.find((m) => m.id === "OTHER_1")).toMatchObject({ name: "ABS CF", setup: { named: true, ready: false } });
  });

  it("refuses a name it can't use, and saves nothing", async () => {
    body({ names: { OTHER_1: "ABS-CF", OTHER_2: "<script>" } });
    const res = await namesRoute.PUT(req());
    expect(res.status).toBe(422);
    expect((await error(res)).message).toMatch(/^Other material 2: use 1–40 letters/);
    await unchanged();
  });

  it("clearing a name takes the material off sale", async () => {
    await seed({ materials: { PLA: true, OTHER_1: true }, customMaterials: { OTHER_1: { name: "PC" } } });
    body({ names: { OTHER_1: "" } });
    expect((await namesRoute.PUT(req())).status).toBe(200);
    expect(await stored()).toMatchObject({ customMaterials: {}, materials: { OTHER_1: false } });
  });
});

describe("switching one of them on (Catalog)", () => {
  it("needs a name first", async () => {
    body({ materials: { PLA: true, OTHER_1: true } });
    const res = await catalogRoute.PUT(req());
    expect(res.status).toBe(422);
    expect(await error(res)).toEqual({ code: "MATERIAL_NOT_READY", message: "Other material 1 needs a name first." });
    await unchanged();
  });

  it("then a live OrcaSlicer profile", async () => {
    await seed({ materials: { PLA: true }, customMaterials: { OTHER_1: { name: "PC" } } });
    body({ materials: { PLA: true, OTHER_1: true } });
    const res = await catalogRoute.PUT(req());
    expect(res.status).toBe(422);
    expect((await error(res)).message).toMatch(/^PC needs an OrcaSlicer profile first/);
  });

  it("goes on sale once both are there, and a Catalog save never undoes a rename", async () => {
    await seed({ materials: { PLA: true }, customMaterials: { OTHER_1: { name: "PC" } } });
    await liveSlot("filament:OTHER_1");
    // The Catalog editor's copy of the names may be stale; they're not its to set.
    body({ materials: { PLA: true, OTHER_1: true }, customMaterials: { OTHER_1: { name: "Stale" } } });
    const res = await catalogRoute.PUT(req());
    expect(res.status).toBe(200);
    expect(await stored()).toMatchObject({ materials: { OTHER_1: true }, customMaterials: { OTHER_1: { name: "PC" } } });

    const offered = await getCatalogAvailability();
    expect(offered.materials.OTHER_1).toBe(true);
  });
});

describe("what customers get", () => {
  it("never offers a material without a live preset of the owner's, whatever is stored", async () => {
    await seed({
      materials: { PLA: true, PETG: true, OTHER_1: true, OTHER_2: true },
      customMaterials: { OTHER_1: { name: "PC" }, OTHER_2: { name: "PA-CF" } },
    });
    await liveSlot("filament:OTHER_2");
    await liveSlot("filament:PLA");
    const offered = await getCatalogAvailability();
    // No built-in presets: PETG is switched on but has none, so it isn't sold.
    expect(offered.materials).toMatchObject({ PLA: true, PETG: false, OTHER_1: false, OTHER_2: true });
  });
});

describe("their copy for /materials", () => {
  const named = () => ({ materials: { PLA: true }, customMaterials: { OTHER_1: { name: "PA-CF" } } });
  const storedCustom = async () => ((await stored()) as { customMaterials: Record<string, { name: string; guide?: object }> }).customMaterials;

  it("saves tidied copy for a named material, and a rename keeps it", async () => {
    await seed(named());
    body({ guides: { OTHER_1: { subtitle: "  Carbon-fibre   nylon ", strength: "Very stiff.", uv: "   " } } });
    expect((await namesRoute.PUT(req())).status).toBe(200);
    expect((await storedCustom()).OTHER_1).toEqual({ name: "PA-CF", guide: { subtitle: "Carbon-fibre nylon", strength: "Very stiff." } });

    body({ names: { OTHER_1: "PA12-CF" } });
    expect((await namesRoute.PUT(req())).status).toBe(200);
    expect((await storedCustom()).OTHER_1).toEqual({ name: "PA12-CF", guide: { subtitle: "Carbon-fibre nylon", strength: "Very stiff." } });
  });

  it("blank copy clears it; clearing the name drops it too", async () => {
    await seed({ ...named(), customMaterials: { OTHER_1: { name: "PA-CF", guide: { strength: "Stiff." } } } });
    body({ guides: { OTHER_1: { strength: " " } } });
    expect((await namesRoute.PUT(req())).status).toBe(200);
    expect((await storedCustom()).OTHER_1).toEqual({ name: "PA-CF" });

    await seed({ ...named(), customMaterials: { OTHER_1: { name: "PA-CF", guide: { strength: "Stiff." } } } });
    body({ names: { OTHER_1: "" } });
    expect((await namesRoute.PUT(req())).status).toBe(200);
    expect((await storedCustom())).toEqual({});
  });

  it("needs the material named first, and bounded rows", async () => {
    await seed(named());
    body({ guides: { OTHER_2: { strength: "Stiff." } } });
    let res = await namesRoute.PUT(req());
    expect(res.status).toBe(422);
    expect((await error(res)).message).toMatch(/^Other material 2: name it first/);

    body({ guides: { OTHER_1: { strength: "x".repeat(301) } } });
    res = await namesRoute.PUT(req());
    expect(res.status).toBe(422);
    await unchanged();
  });

  it("Site can put one on /materials only once it has copy", async () => {
    const profile = { brandName: "Acme", materialsPage: ["PLA", "OTHER_1"] };
    await seed(named());
    body(profile);
    let res = await siteRoute.PUT(req());
    expect(res.status).toBe(422);
    expect(await error(res)).toMatchObject({ code: "NO_MATERIAL_COPY", message: expect.stringMatching(/^PA-CF: write its materials page text/) });
    await unchanged();

    await seed({ ...named(), customMaterials: { OTHER_1: { name: "PA-CF", guide: { strength: "Stiff." } } } });
    body(profile);
    res = await siteRoute.PUT(req());
    expect(res.status).toBe(200);
    expect(((await res.json()) as { materialsPage: string[] }).materialsPage).toEqual(["PLA", "OTHER_1"]);
  });
});
