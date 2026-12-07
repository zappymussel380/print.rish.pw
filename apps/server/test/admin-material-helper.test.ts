import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { defaultAvailability, defaultMaterialHelper } from "@print/shared";
import { settingKeys, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
] as const;

const apiUtil = vi.hoisted(() => ({
  requireAdminApi: vi.fn(async (): Promise<Response | null> => null),
  jsonError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
  readJsonBody: vi.fn(),
}));
const origin = vi.hoisted(() => ({ ok: true }));

vi.mock("@/lib/api-util", async () => ({ ...__actual[0], ...(await (() => apiUtil)()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[1], ...(await (() => ({ assertSameOrigin: () => origin.ok }))()) }));

const route = await import("@/app/api/admin/material-helper/route");
const { toPublicHelper } = await import("@/lib/material-helper");

const req = {} as Request;
const body = (value: unknown) => apiUtil.readJsonBody.mockResolvedValueOnce({ ok: true, value });

beforeEach(() => {
  useTestDatabase();
  apiUtil.requireAdminApi.mockResolvedValue(null);
  origin.ok = true;
});

describe("/api/admin/material-helper", () => {
  it("serves the defaults until saved, then what was saved", async () => {
    expect(await (await route.GET()).json()).toEqual(defaultMaterialHelper());

    const next = {
      ...defaultMaterialHelper(),
      builtIn: { looks: true, strength: true, heat: false, outdoor: true },
      own: { own1: { label: "  Flexible ", description: "Bends without snapping", enabled: true } },
      scores: { PETG: { own1: 3 } },
    };
    body(next);
    const res = await route.PUT(req);
    expect(res.status).toBe(200);
    const saved = await res.json();
    // Normalized: trimmed, and a stock tier keeps the ratings it wasn't sent.
    expect(saved.own.own1.label).toBe("Flexible");
    expect(saved.scores.PETG).toMatchObject({ looks: 2, own1: 3 });
    expect(saved.builtIn.heat).toBe(false);
    expect(await (await route.GET()).json()).toEqual(saved);
  });

  it("refuses bad input, other origins and anyone but the admin", async () => {
    body({ ...defaultMaterialHelper(), scores: { PLA: { looks: 9 } } });
    expect((await route.PUT(req)).status).toBe(422);
    body({ ...defaultMaterialHelper(), own: { own1: { label: "", description: "", enabled: true } } });
    expect((await route.PUT(req)).status).toBe(422);
    origin.ok = false;
    expect((await route.PUT(req)).status).toBe(403);
    apiUtil.requireAdminApi.mockResolvedValue(Response.json({}, { status: 401 }));
    expect((await route.GET()).status).toBe(401);
    expect(await settingKeys()).toEqual([]);
  });
});

describe("the public catalog's helper", () => {
  it("rates only the materials customers can pick now", () => {
    const availability = defaultAvailability();
    const offered = Object.entries(availability.materials).filter(([, on]) => on).map(([id]) => id);
    const helper = toPublicHelper(defaultMaterialHelper(), availability)!;
    expect(Object.keys(helper.scores).sort()).toEqual(offered.sort());
    expect(helper.needs.map((n) => n.id)).toEqual(["looks", "strength", "heat", "outdoor"]);
    expect(toPublicHelper({ ...defaultMaterialHelper(), enabled: false }, availability)).toBeNull();
  });
});
