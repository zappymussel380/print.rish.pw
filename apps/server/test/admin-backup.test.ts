import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { getSetting, putSetting, run, sql } from "@print/db";
import { insertProfile, settingKeys, settingsSnapshot, useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/api-util")) } as typeof import("@/lib/api-util"),
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/slicer-profiles")) } as typeof import("@/lib/slicer-profiles"),
  { ...(await import("@/lib/printer")) } as typeof import("@/lib/printer"),
] as const;

const SECRET = "test-secret-please-ignore-0123456789abcdef";
process.env.SESSION_SECRET = SECRET;

const apiUtil = vi.hoisted(() => ({
  requireAdminApi: vi.fn(async (): Promise<Response | null> => null),
  jsonError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
  readJsonBody: vi.fn(),
}));
const profiles = vi.hoisted(() => ({ queueProfileUpload: vi.fn(), advanced: false }));

vi.mock("@/lib/api-util", async () => ({ ...__actual[0], ...(await (() => apiUtil)()) }));
vi.mock("@/lib/security", async () => ({ ...__actual[1], ...(await (() => ({ assertSameOrigin: () => true }))()) }));
vi.mock("@/lib/slicer-profiles", async () => ({ ...__actual[2], ...(await (() => ({ queueProfileUpload: profiles.queueProfileUpload }))()) }));
vi.mock("@/lib/printer", async () => ({ ...__actual[3], ...(await (() => ({ advancedProfilesEnabled: () => profiles.advanced }))()) }));

const route = await import("@/app/api/admin/backup/route");
const { sealSecret, openSecret } = await import("@/lib/secret-box");

const req = {} as Request;
const body = (value: unknown) => apiUtil.readJsonBody.mockResolvedValueOnce({ ok: true, value });
const download = async () => {
  const res = await route.GET();
  expect(res.status).toBe(200);
  return (await res.json()) as { format: string; version: number; sections: Record<string, any>; presets: any[] };
};
const restore = async (value: unknown) => {
  body(value);
  const res = await route.PUT(req);
  return { status: res.status, json: (await res.json()) as any };
};

const PETG_PRESET = { type: "filament", name: "Shop PETG-HF", inherits: "Generic PETG @System", filament_density: ["1.27"] };

async function seedShop() {
  await putSetting("pricing", { setupFeePaise: 9900, materials: { PLA: { sellPerGramPaise: 180 } } });
  await putSetting("catalogAvailability", {
    materials: { PLA: true, PETG: true, ABS: true, OTHER_1: true },
    colours: { PLA: ["pitch-black"] },
    customMaterials: { OTHER_1: { name: "PETG-HF" } },
  });
  await putSetting("materialHelper", { enabled: true, own: { own1: { label: "Flexible", description: "", enabled: true } }, scores: { PETG: { own1: 2 } } });
  await putSetting("faq", { custom: [{ id: "custom-ship", q: "Do you ship?", a: "Yes, across India." }], hidden: [] });
  await putSetting("shipping", { enabled: true, email: "api@shop.test", passwordSealed: sealSecret("s3cret", "shiprocket-password"), pickupPincode: "411001" });
  await putSetting("mail", {
    enabled: true,
    provider: "resend",
    to: "owner@shop.test",
    from: "Shop <hello@shop.test>",
    resendKeySealed: sealSecret("re_key", "mail-resend-key"),
    smtp: { host: "", port: 587, secure: false, user: "", passSealed: "" },
  });
  await insertProfile({ slot: "filament:OTHER_1", presetName: "Shop PETG-HF", originalName: "petg-hf.json", raw: PETG_PRESET, status: "ACTIVE" });
  await insertProfile({ slot: "filament:OTHER_2", presetName: "Old", originalName: "old.json", raw: { type: "filament", name: "Old" }, status: "RETIRED" });
}

beforeEach(() => {
  useTestDatabase();
  profiles.queueProfileUpload.mockReset().mockResolvedValue(undefined);
  profiles.advanced = false;
  apiUtil.requireAdminApi.mockResolvedValue(null);
  vi.stubEnv("SHIPROCKET_EMAIL", "");
  vi.stubEnv("SHIPROCKET_PASSWORD", "");
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("MAIL_TO", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  process.env.SESSION_SECRET = SECRET;
});

describe("download", () => {
  it("has every saved setting and the live presets, never a password or key", async () => {
    await seedShop();
    const res = await route.GET();
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="print-rish-pw-settings-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const backup = await res.json();
    expect(backup).toMatchObject({ format: "print-shop-settings", version: 1 });
    expect(Object.keys(backup.sections)).toEqual(["pricing", "catalogAvailability", "materialHelper", "faq", "shipping", "mail"]);
    expect(backup.sections.pricing.setupFeePaise).toBe(9900);
    expect(backup.sections.faq.custom).toEqual([{ id: "custom-ship", q: "Do you ship?", a: "Yes, across India." }]);
    expect(backup.sections.catalogAvailability.customMaterials).toEqual({ OTHER_1: { name: "PETG-HF" } });
    expect(backup.sections.shipping).toMatchObject({ email: "api@shop.test", passwordSealed: "" });
    expect(backup.sections.mail.resendKeySealed).toBe("");
    const text = JSON.stringify(backup);
    expect(text).not.toContain(((await getSetting("shipping")) as { passwordSealed: string }).passwordSealed);
    expect(text).not.toContain(((await getSetting("mail")) as { resendKeySealed: string }).resendKeySealed);
    expect(backup.presets).toEqual([{ slot: "filament:OTHER_1", presetName: "Shop PETG-HF", originalName: "petg-hf.json", raw: PETG_PRESET }]);
  });

  it("is for the admin only", async () => {
    apiUtil.requireAdminApi.mockResolvedValue(Response.json({}, { status: 401 }));
    expect((await route.GET()).status).toBe(401);
    expect((await route.PUT(req)).status).toBe(401);
  });
});

describe("restore", () => {
  it("puts a fresh install back as it was, and re-tests the presets", async () => {
    await seedShop();
    const backup = await download();
    const before = await settingKeys();
    run(sql`DELETE FROM "AppSetting"`);
    run(sql`DELETE FROM "SlicerProfileUpload"`);

    const { status, json } = await restore(backup);
    expect(status).toBe(200);
    expect(json.restored).toEqual(["Rates", "Catalog, colours and your own materials", "Material helper", "FAQ", "Shipping", "Email"]);
    for (const key of ["catalogAvailability", "faq"]) expect((await getSetting(key))).toEqual(backup.sections[key]);
    expect(((await getSetting("pricing")) as { setupFeePaise: number }).setupFeePaise).toBe(9900);
    expect((await getSetting("materialHelper"))).toMatchObject({ own: { own1: { label: "Flexible" } }, scores: { PETG: { own1: 2 } } });
    // A fresh install has no password to keep: saved blank, and the owner told.
    expect((await getSetting("shipping"))).toMatchObject({ email: "api@shop.test", passwordSealed: "" });
    expect(json.secretsToReenter).toEqual(["Shiprocket password (Settings → Shipping)", "Resend API key (Settings → Email)"]);
    // The custom material's preset goes through the upload path's test slice.
    expect(profiles.queueProfileUpload).toHaveBeenCalledOnce();
    const [upload, name] = profiles.queueProfileUpload.mock.calls[0]!;
    expect(upload.presets).toEqual([{ slot: "filament:OTHER_1", name: "Shop PETG-HF", raw: PETG_PRESET }]);
    expect(name).toBe("petg-hf.json");
    expect(json.presetsQueued).toBe(1);
    expect(before.length).toBe(6);
  });

  it("puts back every rate over the installer's, spool prices and own materials included", async () => {
    const { defaultPricing, toPricingInput } = await import("@print/shared");
    const rates = toPricingInput(defaultPricing());
    rates.setupFeePaise = 7700;
    for (const m of Object.values(rates.materials!)) {
      m.sellPerGramPaise = Math.round((m.sellPerGramPaise as number) * 10 + 13) / 10;
      m.costPerKgPaise = (m.costPerKgPaise as number) + 1100;
    }
    const spools = rates.internal!.spoolListPriceInr!;
    for (const line of Object.keys(spools)) spools[line] = (spools[line] as number) + 11;
    Object.assign(rates.internal!, { gstRate: 0.12, spoolShippingPaise: 4400, electricityPerKwhPaise: 880, maintenancePerHourPaise: 1500 });
    Object.assign(rates, { electricityPerKwhPaise: 950, maintenancePerGramPaise: 30, kwhPerHour: 0.2, leadTime: { printHoursPerDay: 14, bufferDays: 3 } });
    await putSetting("pricing", rates);
    const backup = await download();
    expect(backup.sections.pricing).toEqual(rates);

    // A fresh install: the installer's per-gram answers, nothing else.
    await putSetting("pricing", { setupFeePaise: 5000, materials: { PLA: { sellPerGramPaise: 200 } } });
    expect((await restore(backup)).status).toBe(200);
    expect((await getSetting("pricing")) as unknown).toEqual(rates);
  });

  it("keeps this install's password or key when it's for the same account", async () => {
    await seedShop();
    const backup = await download();
    const sealed = ((await getSetting("shipping")) as { passwordSealed: string }).passwordSealed;
    run(sql`DELETE FROM "SlicerProfileUpload"`);

    const { json } = await restore(backup);
    expect(((await getSetting("shipping")) as { passwordSealed: string }).passwordSealed).toBe(sealed);
    expect(openSecret(((await getSetting("mail")) as { resendKeySealed: string }).resendKeySealed, "mail-resend-key")).toBe("re_key");
    expect(json.secretsToReenter).toEqual([]);

    // Another Shiprocket account: this install's password isn't for it, and
    // its own shipping works, so that is kept rather than switched off…
    const otherAccount = { ...backup, presets: [], sections: { shipping: { ...backup.sections.shipping, email: "other@shop.test" } } };
    const kept = (await restore(otherAccount)).json;
    expect((await getSetting("shipping"))).toMatchObject({ email: "api@shop.test", passwordSealed: sealed });
    expect(kept.skipped).toContainEqual({ what: "Shipping", why: expect.stringContaining("was kept") });

    // …but where it isn't working anyway, it's restored and the owner told.
    await putSetting("shipping", { ...((await getSetting("shipping")) as object), enabled: false });
    const other = (await restore(otherAccount)).json;
    expect((await getSetting("shipping"))).toMatchObject({ email: "other@shop.test", passwordSealed: "" });
    expect(other.secretsToReenter).toEqual(["Shiprocket password (Settings → Shipping)"]);
  });

  it("never switches off shipping that works from the environment", async () => {
    await seedShop();
    const backup = await download();
    run(sql`DELETE FROM "AppSetting"`);
    vi.stubEnv("SHIPROCKET_EMAIL", "env@shop.test");
    vi.stubEnv("SHIPROCKET_PASSWORD", "env-pw");

    const { json } = await restore({ ...backup, presets: [] });
    expect(((await getSetting("shipping")) !== null)).toBe(false);
    expect(json.skipped).toContainEqual({ what: "Shipping", why: expect.stringContaining("was kept") });
    expect(json.restored).not.toContain("Shipping");
  });

  it("refuses anything that isn't a whole, valid backup, and writes nothing", async () => {
    await seedShop();
    const backup = await download();
    const before = await settingsSnapshot();

    expect((await restore({ hello: "world" })).status).toBe(422);
    expect((await restore({ ...backup, format: "something-else" })).status).toBe(422);
    const newer = await restore({ ...backup, version: 2 });
    expect(newer.status).toBe(422);
    expect(newer.json.error.message).toMatch(/newer version/);
    const broken = await restore({ ...backup, sections: { ...backup.sections, faq: { custom: "not a list" } } });
    expect(broken.status).toBe(422);
    expect(broken.json.error.message).toBe("Nothing was restored: FAQ in that file isn't valid.");
    expect(await settingsSnapshot()).toEqual(before);
    expect(profiles.queueProfileUpload).not.toHaveBeenCalled();
  });

  it("skips section names inherited from Object, like constructor and __proto__", async () => {
    await seedShop();
    const backup = await download();
    const before = await settingsSnapshot();
    // JSON.parse makes "__proto__" an own key, as a real upload would (the envelope schema drops it).
    const sections = JSON.parse('{"constructor":{},"toString":{},"__proto__":{},"hasOwnProperty":{}}');
    const { status, json } = await restore({ ...backup, sections, presets: [] });
    expect(status).toBe(200);
    expect(json.restored).toEqual([]);
    expect(json.skipped.map((s: { what: string }) => s.what).sort()).toEqual(["constructor", "hasOwnProperty", "toString"]);
    expect(await settingsSnapshot()).toEqual(before);
  });

  it("skips presets this install can't use or already has live", async () => {
    await seedShop();
    const backup = await download();
    const processPreset = { slot: "process:200", presetName: "Fast 0.2", originalName: "fast.json", raw: { type: "process", name: "Fast 0.2" } };
    const { json } = await restore({ ...backup, sections: {}, presets: [...backup.presets, processPreset] });
    expect(json.skipped).toEqual([
      { what: 'Preset "Shop PETG-HF"', why: "already live here" },
      { what: 'Preset "Fast 0.2"', why: expect.stringContaining("advanced mode is off") },
    ]);
    expect(profiles.queueProfileUpload).not.toHaveBeenCalled();

    // In advanced mode the process preset is restored too.
    profiles.advanced = true;
    const advanced = await restore({ ...backup, sections: {}, presets: [processPreset] });
    expect(advanced.json.presetsQueued).toBe(1);
  });
});
