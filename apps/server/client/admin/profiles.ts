/**
 * Admin → Filament: the shop's own materials (custom-materials) and the
 * owner's own OrcaSlicer presets (slicer-profiles): a filament preset for every
 * material sold (none are built in) and, in advanced mode, the printer and its
 * processes too. Both
 * read the slicer-profile state, polled while a test slice runs; when one
 * settles the page reloads, so Catalog knows a material can go on sale.
 */
import {
  CUSTOM_FILAMENT_SLOTS,
  CUSTOM_GUIDE_LIMITS,
  CUSTOM_MATERIAL_IDS,
  CUSTOM_MATERIAL_NAME_MAX,
  DENSITY_MAX,
  DENSITY_MIN,
  MATERIAL_GUIDE_ROWS,
  ORCA_GENERIC_FILAMENTS,
  customFilamentSlot,
  genericLabel,
  startingPreset,
  type CustomMaterialGuide,
  type CustomMaterialId,
  type CustomMaterialNames,
  type OrcaGenericFilament,
  type ProfileSlot,
  type PublicMaterial,
} from "@print/shared";
import type { SlicerProfilesState } from "../../lib/slicer-profiles";
import { api, button, h, messageOf, note, reloadPage, renderer, setDirty, textInput, type ApiResult, type Child, type Editor } from "./kit";

const PROFILES_API = "/api/admin/slicer-profiles";
const NAMES_API = "/api/admin/custom-materials";
const POLL_MS = 2500;

// ------------------------------------------------------ shared profile state

let profiles: SlicerProfilesState;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let wasBusy = false;

function setProfiles(next: SlicerProfilesState): void {
  profiles = next;
  for (const listener of listeners) listener();
  if (profiles.busy) {
    wasBusy = true;
    timer ??= setInterval(async () => {
      const result = await api<SlicerProfilesState>(PROFILES_API);
      if (result.ok && result.data) setProfiles(result.data);
    }, POLL_MS);
  } else {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (wasBusy) {
      wasBusy = false;
      reloadPage();
    }
  }
}

export function initProfiles(initial: SlicerProfilesState): void {
  profiles = initial;
  wasBusy = false;
  if (initial.busy) setProfiles(initial);
}

/** A file picker outside the re-rendered body, so a re-render can't drop it. */
function filePicker(ed: Editor, accept: string, label: string, onFile: (file: File) => void): HTMLInputElement {
  const input = h("input", { type: "file", accept, hidden: true, "aria-label": label });
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.value = "";
    if (file) onFile(file);
  });
  ed.details.append(input);
  return input;
}

const tooLarge = (result: ApiResult<unknown>, fallback: string) => (result.status === 413 ? "That file is too large (2 MB at most)." : messageOf(result, fallback));

// --------------------------------------------------------- your own materials

const GUIDE_FIELDS: { key: keyof CustomMaterialGuide; label: string; max: number }[] = [
  { key: "subtitle", label: "What it is", max: CUSTOM_GUIDE_LIMITS.subtitle },
  ...MATERIAL_GUIDE_ROWS.map((r) => ({ key: r.key, label: r.label, max: CUSTOM_GUIDE_LIMITS.row })),
];

/** Four slots for whatever the shop prints beyond the built-in list. Each needs
 *  a name and an OrcaSlicer filament profile, which the worker test-slices
 *  before quotes use it; optional copy for /materials is written here too. */
export function mountCustomMaterials(ed: Editor, catalog: { materials: PublicMaterial[] }, materialNames: CustomMaterialNames): void {
  const s = {
    // Only what the owner has typed and not saved; otherwise the saved value.
    names: {} as Partial<Record<CustomMaterialId, string>>,
    generic: {} as Partial<Record<CustomMaterialId, OrcaGenericFilament>>,
    density: {} as Partial<Record<CustomMaterialId, string>>,
    guides: {} as Partial<Record<CustomMaterialId, CustomMaterialGuide>>,
    guideOpen: {} as Partial<Record<CustomMaterialId, boolean>>,
    pending: null as CustomMaterialId | null,
    errors: {} as Partial<Record<CustomMaterialId, string>>,
  };
  const dirtyNow = () => setDirty(ed.name, Object.keys(s.names).length + Object.keys(s.guides).length > 0);
  let uploadFor: CustomMaterialId | null = null;

  const slotOf = (id: CustomMaterialId) => profiles.slots.find((x) => x.slot === customFilamentSlot(id));
  const shownGeneric = (id: CustomMaterialId): OrcaGenericFilament => {
    const slot = slotOf(id);
    return s.generic[id] ?? slot?.pending?.startedFrom ?? slot?.live?.startedFrom ?? ORCA_GENERIC_FILAMENTS[0];
  };
  const shownDensity = (id: CustomMaterialId): string => {
    if (s.density[id] !== undefined) return s.density[id];
    const slot = slotOf(id);
    const saved = slot?.pending?.densityGcm3 ?? slot?.live?.densityGcm3;
    return saved === undefined ? "" : saved.toFixed(2);
  };

  const run = async (id: CustomMaterialId, work: () => Promise<string | null>) => {
    delete s.errors[id];
    s.pending = id;
    render();
    try {
      const problem = await work();
      if (problem) s.errors[id] = problem;
    } finally {
      s.pending = null;
      render();
    }
  };

  const putNames = (body: unknown, fallback: string, done: () => void) => async () => {
    const result = await api(NAMES_API, { method: "PUT", json: body });
    if (!result.ok) return messageOf(result, fallback);
    done();
    dirtyNow();
    reloadPage();
    return null;
  };

  /** Store a preset and queue its test; null when queued, else the problem. */
  const sendPreset = async (id: CustomMaterialId, body: Blob, fileName: string): Promise<string | null> => {
    const result = await api<SlicerProfilesState>(`${PROFILES_API}?slot=${encodeURIComponent(customFilamentSlot(id))}&name=${encodeURIComponent(fileName)}`, {
      method: "POST",
      body,
      type: "application/octet-stream",
    });
    if (!result.ok || !result.data) return tooLarge(result, "The upload failed.");
    // Drop the owner's unsent choices, so the boxes show what was just sent.
    delete s.generic[id];
    delete s.density[id];
    setProfiles(result.data);
    return null;
  };

  const picker = filePicker(ed, ".json,.orca_filament,application/json,application/zip", "OrcaSlicer filament preset", (file) => {
    const id = uploadFor;
    if (id) void run(id, () => sendPreset(id, file, file.name));
  });

  const startFromGeneric = (id: CustomMaterialId, name: string) =>
    run(id, async () => {
      const base = shownGeneric(id);
      const d = Number(shownDensity(id));
      if (!(d >= DENSITY_MIN && d <= DENSITY_MAX)) return `Enter your filament's density (${DENSITY_MIN}–${DENSITY_MAX} g/cm³) — it's on the spool or its datasheet.`;
      const preset = JSON.stringify(startingPreset(name, base, d));
      return sendPreset(id, new Blob([preset], { type: "application/json" }), `${name} (from ${genericLabel(base)}).json`);
    });

  const removeProfile = (id: CustomMaterialId) =>
    run(id, async () => {
      const result = await api<SlicerProfilesState>(`${PROFILES_API}?slot=${encodeURIComponent(customFilamentSlot(id))}`, { method: "DELETE" });
      if (!result.ok || !result.data) return messageOf(result, "Couldn't remove the profile.");
      setProfiles(result.data);
      reloadPage();
      return null;
    });

  const guideFields = (id: CustomMaterialId, name: string, busy: boolean) => {
    const saved = materialNames[id]?.guide ?? {};
    const draft = s.guides[id];
    const guide = draft ?? saved;
    const has = Object.keys(saved).length > 0;
    const changed = draft !== undefined && GUIDE_FIELDS.some((f) => (draft[f.key] ?? "").trim() !== (saved[f.key] ?? ""));
    const details = h(
      "details",
      { class: "sub-fold", open: !!s.guideOpen[id] },
      h("summary", null, h("span", null, `Materials page text ${has ? "· written" : "· optional"}`), h("span", null, "edit")),
      h(
        "div",
        { class: "sub-fold-body" },
        note(`How ${name} compares on /materials. Blank rows read “Ask us about this.” Once there's some text, tick ${name} under Site → Materials page (Site in the admin menu) to show it.`),
        GUIDE_FIELDS.map((f) =>
          h(
            "label",
            { class: "afield text-xs" },
            h("span", { class: "afield-name muted" }, f.label),
            textInput({
              value: guide[f.key] ?? "",
              multiline: f.key === "subtitle" ? 1 : 2,
              attrs: { maxlength: f.max, placeholder: f.key === "subtitle" ? "e.g. Carbon-fibre filled nylon" : null, "aria-label": `${name}: ${f.label}` },
              onInput: (v) => {
                s.guides[id] = { ...guide, [f.key]: v };
                dirtyNow();
                render();
              },
            }),
          ),
        ),
        button(
          "Save text",
          () =>
            void run(
              id,
              putNames({ guides: { [id]: guide } }, "Saving the text failed.", () => {
                delete s.guides[id];
              }),
            ),
          { ghost: true, disabled: !changed, busy, busyText: "Saving…" },
        ),
      ),
    );
    details.addEventListener("toggle", () => (s.guideOpen[id] = details.open));
    return details;
  };

  const view = (): Child[] => {
    ed.status(profiles.busy ? "testing…" : "edit");
    return [
      note(
        "Print something that isn't in the list? Set up to four of your own. Give each a name and an OrcaSlicer filament profile: start from one of OrcaSlicer's generics with your filament's density, or upload the preset you tuned (in OrcaSlicer: the filament's settings → Export → .json). Every profile is test-sliced before quotes use it. Then switch the material on and add its colours in Catalog, and set its prices in Rates.",
      ),
      h(
        "ul",
        { class: "slot-list" },
        CUSTOM_MATERIAL_IDS.map((id, i) => {
          const material = catalog.materials.find((m) => m.id === id);
          const savedName = material?.setup?.named ? material.name : "";
          const slot = slotOf(id);
          const busy = s.pending === id;
          const name = s.names[id] ?? savedName;
          const nameChanged = name.trim() !== savedName;
          return h(
            "li",
            { class: "slot" },
            h(
              "div",
              { class: "inline-row" },
              h("span", { class: "slot-label" }, `Material ${i + 1}`),
              textInput({
                value: name,
                class: "flex-1",
                attrs: { maxlength: CUSTOM_MATERIAL_NAME_MAX, placeholder: "Name customers see, e.g. ABS-CF", "aria-label": `Material ${i + 1} name` },
                onInput: (v) => {
                  s.names[id] = v;
                  dirtyNow();
                  render();
                },
              }),
              button(
                name.trim() === "" && savedName ? "Clear" : "Save name",
                () =>
                  void run(
                    id,
                    putNames({ names: { [id]: name } }, "Saving the name failed.", () => {
                      delete s.names[id];
                    }),
                  ),
                { ghost: true, disabled: busy || !nameChanged },
              ),
            ),
            h(
              "p",
              { class: "hint hint-faint" },
              slot?.live
                ? [
                    "OrcaSlicer profile: ",
                    h("span", { class: "muted" }, slot.live.presetName),
                    slot.live.densityGcm3 !== undefined ? ` · density ${slot.live.densityGcm3.toFixed(2)} g/cm³` : "",
                    slot.live.testGrams != null ? ` · test cube ${slot.live.testGrams.toFixed(1)} g` : "",
                  ]
                : "No OrcaSlicer profile yet.",
              slot?.testing
                ? h(
                    "span",
                    { class: "accent" },
                    ` · testing a profile${slot.pending?.densityGcm3 !== undefined ? ` (density ${slot.pending.densityGcm3.toFixed(2)} g/cm³)` : ""} on a 20 mm cube…`,
                  )
                : null,
              material?.enabled && material.setup?.ready ? " · on sale" : null,
              material?.setup?.ready && !material.enabled ? h("span", { class: "muted" }, " · ready: switch it on in Catalog, and give it a colour") : null,
            ),
            slot?.lastError ? h("p", { class: "hint hint-danger", role: "alert" }, `The last profile didn't pass, so nothing changed: ${slot.lastError}`) : null,
            savedName && slot?.fromFolder
              ? h("p", { class: "hint hint-faint" }, `This profile comes from the profiles folder on the server (filament/${id}/). Change or remove the file there and restart the shop to update it.`)
              : savedName
              ? h(
                  "div",
                  { class: "inline-row" },
                  h(
                    "select",
                    {
                      class: "input-base input-sm input-auto",
                      "aria-label": `${savedName}: OrcaSlicer generic to start from`,
                      onchange: (e: Event) => {
                        s.generic[id] = (e.target as HTMLSelectElement).value as OrcaGenericFilament;
                        render();
                      },
                    },
                    ORCA_GENERIC_FILAMENTS.map((g) => h("option", { value: g, selected: g === shownGeneric(id) }, `Start from ${genericLabel(g)}`)),
                  ),
                  h(
                    "label",
                    { class: "inline-row nowrap text-xs faint" },
                    "Density",
                    textInput({
                      value: shownDensity(id),
                      class: "input-density",
                      attrs: { inputmode: "decimal", placeholder: "e.g. 1.24", "aria-label": `${savedName}: filament density in g/cm³` },
                      onInput: (v) => {
                        s.density[id] = v;
                        render();
                      },
                    }),
                    "g/cm³",
                  ),
                  button("Use this", () => void startFromGeneric(id, savedName), { ghost: true, disabled: !!slot?.testing, busy, busyText: "Working…" }),
                  h("span", { class: "hint hint-faint" }, "or"),
                  button(
                    "Upload your preset",
                    () => {
                      uploadFor = id;
                      delete s.errors[id];
                      picker.click();
                    },
                    { ghost: true, disabled: busy || !!slot?.testing },
                  ),
                  slot?.live ? button("Remove profile", () => void removeProfile(id), { ghost: true, disabled: busy }) : null,
                )
              : h("p", { class: "hint hint-faint" }, "Name it first; then give it an OrcaSlicer profile."),
            savedName ? guideFields(id, savedName, busy) : null,
            s.errors[id] ? h("p", { class: "hint hint-danger", role: "alert" }, s.errors[id]) : null,
          );
        }),
      ),
    ];
  };
  const render = renderer(ed.body, view);
  listeners.add(render);
}

// ------------------------------------------------------- advanced profiles

const STATUS_TEXT: Record<SlicerProfilesState["uploads"][number]["status"], string> = {
  testing: "Test slicing…",
  failed: "Failed — nothing changed",
  live: "Live",
  replaced: "Replaced",
};

/** The shop's own materials have their own card above. */
const isCustomFilamentSlot = (slot: ProfileSlot) => (CUSTOM_FILAMENT_SLOTS as readonly string[]).includes(slot);

/** The owner's own OrcaSlicer presets: a filament preset per material sold,
 *  and in advanced mode the printer and its processes. Every upload is test
 *  sliced before it replaces what's live; a printer or process row without an
 *  upload keeps the printer's own preset, a material without one isn't sold. */
export function mountSlicerProfiles(ed: Editor): void {
  const s = { pendingSlot: null as ProfileSlot | null, error: null as string | null, notice: null as string | null };
  let uploadSlot: ProfileSlot | null = null;

  const picker = filePicker(ed, ".json,.orca_printer,.orca_filament,application/json,application/zip", "OrcaSlicer preset or bundle", async (file) => {
    const slot = uploadSlot;
    if (!slot) return;
    s.pendingSlot = slot;
    render();
    const result = await api<SlicerProfilesState & { ignored?: string[] }>(`${PROFILES_API}?slot=${encodeURIComponent(slot)}&name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      body: file,
      type: "application/octet-stream",
    });
    s.pendingSlot = null;
    if (!result.ok || !result.data) s.error = tooLarge(result, "The upload failed.");
    else {
      if (result.data.ignored?.length) s.notice = `Not used from the bundle: ${result.data.ignored.join(", ")}. Upload filament presets on their material's row.`;
      setProfiles(result.data);
    }
    render();
  });

  const switchToInstalled = async (slot: ProfileSlot) => {
    Object.assign(s, { error: null, notice: null, pendingSlot: slot });
    render();
    const result = await api<SlicerProfilesState>(`${PROFILES_API}?slot=${encodeURIComponent(slot)}`, { method: "DELETE" });
    s.pendingSlot = null;
    if (!result.ok || !result.data) s.error = messageOf(result, "Couldn't remove that preset.");
    else {
      setProfiles(result.data);
      reloadPage();
    }
    render();
  };

  const view = (): Child[] => {
    ed.status(profiles.busy ? "testing…" : "edit");
    const { printer } = profiles;
    return [
      h(
        "div",
        null,
        h("p", { class: "text-sm strong-650" }, `${printer.name} · ${printer.bedMm.join(" × ")} mm · ${printer.nozzleMm} mm nozzle`),
        h(
          "p",
          { class: "hint hint-faint mt-1" },
          profiles.slots.some((r) => r.slot === "machine")
            ? "Upload presets you've tuned in OrcaSlicer: a whole printer as a bundle (File → Export → Export Preset Bundle → Printer bundle) or single presets as .json. Every upload is test-sliced before it replaces anything. A printer or process row without an upload uses the printer's own preset; a material without a filament preset isn't on sale."
            : "Upload the filament preset you print each material with (in OrcaSlicer: the filament's settings → Export → .json). Every upload is test-sliced before quotes use it. No material comes with a preset, so one without yours isn't on sale.",
        ),
        h(
          "p",
          { class: "hint hint-faint mt-1" },
          "Rows marked “from the profiles folder” come from the files in the profiles folder on the server (printer/, process/, filament/): change or remove a file there and restart the shop to update them. ",
          h("a", { href: "/admin/setup", class: "underline" }, "Setup tour"),
        ),
      ),
      h(
        "ul",
        { class: "slot-list" },
        profiles.slots
          .filter((r) => !isCustomFilamentSlot(r.slot))
          .map((r) => {
            const busy = s.pendingSlot === r.slot;
            return h(
              "li",
              { class: "slot slot-row" },
              h(
                "div",
                { class: "slot-text" },
                h("p", { class: "text-sm strong-600" }, r.label),
                h(
                  "p",
                  { class: "hint hint-faint mt-0h" },
                  r.live
                    ? [h("span", { class: "muted" }, r.live.presetName), ` · ${r.live.originalName}`, r.live.testGrams != null ? ` · test cube ${r.live.testGrams.toFixed(1)} g` : ""]
                    : r.slot === "machine" && !printer.ready
                      ? "Not set up yet"
                      : r.slot.startsWith("filament:")
                        ? "No preset yet — not on sale"
                        : "The printer's own preset",
                  r.testing ? h("span", { class: "accent" }, " · testing…") : null,
                  r.fromFolder ? h("span", { class: "accent" }, " · from the profiles folder") : null,
                ),
                r.lastError ? h("p", { class: "hint hint-danger mt-0h" }, `Didn't pass, so nothing changed: ${r.lastError}`) : null,
              ),
              r.fromFolder
                ? null
                : h(
                "div",
                { class: "inline-row nowrap" },
                button(
                  r.slot === "machine" ? "Upload printer" : "Upload",
                  () => {
                    uploadSlot = r.slot;
                    s.error = null;
                    s.notice = null;
                    picker.click();
                  },
                  { ghost: true, busy, busyText: "Working…", attrs: { "aria-label": `Upload ${r.label}` } },
                ),
                r.live
                  ? button(r.slot.startsWith("filament:") ? "Remove" : "Use the printer's own", () => void switchToInstalled(r.slot), { ghost: true, disabled: busy })
                  : null,
              ),
            );
          }),
      ),
      s.error ? h("p", { class: "hint hint-danger", role: "alert" }, s.error) : null,
      s.notice ? h("p", { class: "hint hint-faint" }, s.notice) : null,
      profiles.uploads.length > 0
        ? h(
            "div",
            null,
            h("p", { class: "text-sm strong-650" }, "Recent uploads"),
            h(
              "ul",
              { class: "stack-2 mt-2" },
              profiles.uploads.map((u) =>
                h(
                  "li",
                  { class: "text-xs" },
                  h("p", null, h("span", { class: "strong-600 muted" }, u.originalName), u.source === "folder" ? h("span", { class: "faint" }, " (profiles folder)") : null, " ", h("span", { class: u.status === "failed" ? "danger" : "faint" }, `· ${STATUS_TEXT[u.status]}`)),
                  u.error ? h("p", { class: "danger mt-0h" }, u.error) : null,
                  u.presets.filter((p) => p.note).map((p) => h("p", { class: "faint mt-0h" }, `${p.presetName}: ${p.note}`)),
                ),
              ),
            ),
          )
        : null,
    ];
  };
  const render = renderer(ed.body, view);
  listeners.add(render);
}
