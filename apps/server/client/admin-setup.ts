/**
 * /admin/setup: the first-run tour. The printer (picked from OrcaSlicer's
 * list, or the owner's own export), the filament presets (none are built in),
 * then the shop's details. Every preset goes through the same upload as
 * Filament → Slicer profiles, so nothing is live until its test slice passes.
 */
import {
  DEFAULT_SITE_PROFILE,
  LAYER_HEIGHTS_UM,
  SITE_PROFILE_LIMITS,
  defaultMaterialFor,
  firstValue,
  initialsFor,
  readOrcaPresets,
  siteProfileFieldSchemas,
  type MaterialId,
  type OrcaProfile,
  type ProfileSlot,
  type SiteProfile,
} from "@print/shared";
import type { ServerSettingsView } from "../lib/server-settings";
import type { SlicerProfilesState } from "../lib/slicer-profiles";
import { api, button, checkbox, h, hint, messageOf, note, pageData, renderer, type ApiResult, type Child } from "./admin/kit";
import { newPicker, printerPicker, saveServerSettings } from "./admin/server";

interface Data {
  slicerProfiles: SlicerProfilesState;
  advanced: boolean;
  profile: SiteProfile | null;
  server: ServerSettingsView;
}

const API = "/api/admin/slicer-profiles";
const POLL_MS = 2500;
const ACCEPT = ".json,.orca_printer,.orca_filament,application/json,application/zip";

type Step = "welcome" | "printer" | "process" | "filament" | "shop" | "done";
type UploadStep = "printer" | "process" | "filament";
const STEP_TITLE: Record<Step, string> = {
  welcome: "Welcome",
  printer: "Printer",
  process: "Process presets",
  filament: "Filaments",
  shop: "Shop details",
  done: "Done",
};
const isUploadStep = (s: Step): s is UploadStep => s === "printer" || s === "process" || s === "filament";
type SlotRow = SlicerProfilesState["slots"][number];

/** A file the owner picked, with the slot the tour suggests for it. */
interface Picked {
  id: string;
  file: File;
  presetName: string;
  /** "" until the owner picks one; null for a printer bundle (it places itself). */
  slot: ProfileSlot | "" | null;
  status: "ready" | "sending" | "sent" | "error";
  message?: string;
}

const isBundle = (file: File) => /\.orca_(printer|filament)$/i.test(file.name);

/** Layer height a process preset prints at: its own setting, else the height
 *  in its name ("0.20mm Standard @MyKlipper"). Only a suggestion. */
function guessProcessSlot(raw: OrcaProfile): ProfileSlot | "" {
  const named = /(\d+(?:\.\d+)?)\s*mm/i.exec(`${String(raw.name ?? "")} ${String(raw.inherits ?? "")}`)?.[1];
  const mm = Number(firstValue(raw.layer_height)) || Number(named);
  const um = LAYER_HEIGHTS_UM.find((u) => Math.abs(u / 1000 - mm) < 1e-6);
  return um ? (`process:${um}` as ProfileSlot) : "";
}

/** The material a filament preset is most likely for, from its type, else its
 *  name and parent ("Generic PETG-CF @…"). Only a suggestion. */
function guessFilamentSlot(raw: OrcaProfile): ProfileSlot | "" {
  const direct = defaultMaterialFor(raw);
  if (direct) return `filament:${direct}` as ProfileSlot;
  const text = `${String(raw.name ?? "")} ${String(raw.inherits ?? "")}`.toUpperCase();
  const rules: [RegExp, MaterialId][] = [
    [/PLA[\s-]?CF/, "PLA_CF"],
    [/PETG[\s-]?CF/, "PETG_PREMIUM"],
    [/SILK|MATTE|GALAXY|MARBLE|WOOD/, "PLA_AESTHETIC"],
    [/PETG|PCTG/, "PETG"],
    [/\bASA\b/, "ASA"],
    [/\bABS\b/, "ABS"],
    [/TPU|TPE/, "TPU"],
    [/PLA/, "PLA"],
  ];
  const hit = rules.find(([re]) => re.test(text));
  return hit ? (`filament:${hit[1]}` as ProfileSlot) : "";
}

async function readPresets(file: File): Promise<OrcaProfile[]> {
  try {
    return readOrcaPresets(new Uint8Array(await file.arrayBuffer()), file.name).map((p) => p.raw);
  } catch {
    return [];
  }
}

const tooLarge = (result: ApiResult<unknown>, fallback: string) => (result.status === 413 ? "That file is too large (2 MB at most)." : messageOf(result, fallback));

const data = pageData<Data>("admin-data");
const root = document.querySelector<HTMLElement>("[data-setup]")!;

const s = {
  profiles: data.slicerProfiles,
  step: "welcome" as Step,
  printerSource: "list" as "list" | "own",
  picked: { printer: [], process: [], filament: [] } as Record<UploadStep, Picked[]>,
  error: null as string | null,
  finishing: false,
  over: false,
  shopName: data.profile?.brandName ?? DEFAULT_SITE_PROFILE.brandName,
  listed: { machine: "", multi: false, state: "idle" as "idle" | "saving" | "restarting" | "slow", error: null as string | null },
};

const has = (kind: "machine" | "process") => s.profiles.slots.some((r) => (kind === "machine" ? r.slot === "machine" : r.slot.startsWith("process:")));
const steps = (): Step[] => ["welcome", ...(has("machine") ? (["printer"] as const) : []), ...(has("process") ? (["process"] as const) : []), "filament", "shop", "done"];
const startAt = new URLSearchParams(location.search).get("step");
if (startAt && (steps() as string[]).includes(startAt)) s.step = startAt as Step;

const canPickListed = data.server.editable && !data.server.locked.printer;

const slotsFor = (step: UploadStep) =>
  s.profiles.slots.filter((r) => (step === "printer" ? r.slot === "machine" : step === "process" ? r.slot.startsWith("process:") : r.slot.startsWith("filament:")));
const open = (step: UploadStep) => slotsFor(step).filter((r) => !r.fromFolder);

// The shop can't quote without its printer, so the tour waits for one: a real
// printer already (picked from the list, or the owner's live preset), the
// owner's being test-sliced, or one in the profiles folder.
const printerSet = () => {
  const machine = s.profiles.slots.find((r) => r.slot === "machine");
  return s.profiles.printer.ready || !machine || Boolean(machine.testing || machine.fromFolder);
};
// No material has a built-in preset: the shop needs one of the owner's.
const filamentSet = () => s.profiles.slots.some((r) => r.slot.startsWith("filament:") && Boolean(r.live || r.testing || r.fromFolder));

// ------------------------------------------------------------- polling

let timer: ReturnType<typeof setInterval> | undefined;
function setProfiles(next: SlicerProfilesState): void {
  s.profiles = next;
  if (next.busy) {
    timer ??= setInterval(async () => {
      const result = await api<SlicerProfilesState>(API);
      if (result.ok && result.data) setProfiles(result.data);
    }, POLL_MS);
  } else if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
  render();
}

// --------------------------------------------------------------- uploads

async function addFiles(step: UploadStep, files: FileList | File[]): Promise<void> {
  if (files.length === 0) return;
  s.error = null;
  const added: Picked[] = [];
  for (const file of Array.from(files)) {
    const raw = (await readPresets(file))[0] ?? {};
    let slot: Picked["slot"] = "";
    if (step === "printer") slot = isBundle(file) ? null : "machine";
    else if (step === "process") slot = guessProcessSlot(raw);
    else slot = guessFilamentSlot(raw);
    // A suggestion the folder already fills isn't one the owner can take.
    if (slot && open(step).every((r) => r.slot !== slot)) slot = "";
    added.push({ id: `${file.name}-${file.size}-${file.lastModified}`, file, presetName: String(raw.name ?? file.name), slot, status: "ready" });
  }
  const kept = step === "printer" ? added.slice(-1) : added;
  s.picked[step] = step === "printer" ? kept : [...s.picked[step], ...added];
  render();
  // A printer file places itself: dropping it is uploading it.
  if (step === "printer") await sendItems(step, kept);
}

async function sendItems(step: UploadStep, items: readonly Picked[]): Promise<void> {
  s.error = null;
  for (const item of items.filter((x) => x.status === "ready" || x.status === "error")) {
    if (item.slot === "") {
      Object.assign(item, { status: "error", message: "Choose where it goes first." });
      continue;
    }
    Object.assign(item, { status: "sending", message: undefined });
    render();
    const query = new URLSearchParams({ name: item.file.name });
    if (item.slot) query.set("slot", item.slot);
    const result = await api<SlicerProfilesState & { ignored?: string[] }>(`${API}?${query}`, {
      method: "POST",
      body: item.file,
      type: "application/octet-stream",
    });
    if (!result.ok || !result.data) {
      Object.assign(item, { status: "error", message: tooLarge(result, "The upload failed.") });
      render();
      continue;
    }
    Object.assign(item, {
      status: "sent",
      message: result.data.ignored?.length ? `Not used from it: ${result.data.ignored.join(", ")}.` : undefined,
    });
    setProfiles(result.data);
  }
  render();
}

async function finish(): Promise<void> {
  s.finishing = true;
  render();
  const result = await api("/api/admin/setup", { method: "POST" });
  if (!result.ok) {
    s.error = messageOf(result, "Couldn't save that setup is done.");
    s.finishing = false;
    render();
    return;
  }
  location.assign("/admin");
}

function go(to: number): void {
  const all = steps();
  s.step = all[Math.max(0, Math.min(all.length - 1, to))]!;
  s.error = null;
  render();
  root.scrollIntoView({ block: "start" });
}

// ------------------------------------------------------------- the steps

function welcome(all: Step[]): Child[] {
  const what: Partial<Record<Step, string>> = {
    printer: "Pick your printer from OrcaSlicer's list, or drop in your own OrcaSlicer export. Quotes are sliced with it.",
    process: "Your 0.12, 0.16 and 0.20 mm process presets, if the printer bundle didn't bring them.",
    filament: "The filament presets you print with, one per material you sell. No material comes with one, so you need at least one.",
    shop: "Your shop's name, city and contact details for the site, quotes and PDFs.",
  };
  return [
    h("p", { class: "text-sm muted" }, "A few short steps and customers can start getting instant quotes. Every preset you upload is test-sliced on a 20 mm cube before quotes use it, and you can change everything later."),
    h(
      "ol",
      { class: "setup-what" },
      all.filter((x) => what[x]).map((x) => h("li", null, h("span", { class: "setup-num" }, String(all.indexOf(x) + 1)), h("span", null, h("b", null, STEP_TITLE[x]), ` — ${what[x]}`))),
    ),
    data.advanced
      ? note("If you'll upload your own presets, have OrcaSlicer open with your printer set up: you'll export them from File → Export. Files go in exactly as OrcaSlicer writes them.")
      : note(`Your printer, the ${s.profiles.printer.name}, is set up; its profiles are ready. Here you add the filament presets you print with.`),
  ];
}

function uploadIntro(step: UploadStep): Child {
  if (step === "printer") {
    return h(
      "p",
      { class: "text-sm muted" },
      "In OrcaSlicer: ",
      h("b", null, "File → Export → Export Preset Bundle → Printer bundle"),
      ", and pick your printer. That gives an ",
      h("code", null, ".orca_printer"),
      " file with the printer and its process presets; its 0.12, 0.16 and 0.20 mm processes are used for those layer heights. A single printer preset (",
      h("code", null, ".json"),
      ") works too. It uploads as soon as you drop it.",
    );
  }
  if (step === "process") {
    return h("p", { class: "text-sm muted" }, "Optional if your printer bundle had them. Export a process preset from OrcaSlicer as .json; each one is used for the layer height it prints at — check the suggestion before uploading.");
  }
  return h(
    "p",
    { class: "text-sm muted" },
    "Export each filament preset as .json (or an .orca_filament bundle holding just that filament) and check the material it's for. Silk and matte PLA go to the aesthetic tier, carbon-fibre PETG to premium PETG, anything else to one of your own materials. A material without your preset isn't on sale.",
  );
}

/** A drop target for OrcaSlicer exports; a click (or Enter) picks files instead. */
function dropZone(step: UploadStep): Child {
  const disabled = open(step).length === 0;
  const multiple = step !== "printer";
  const label = step === "printer" ? "Drop your printer bundle here" : step === "process" ? "Drop process presets here" : "Drop filament presets here";
  const types = step === "printer" ? ".orca_printer or .json" : step === "process" ? ".json" : ".json or .orca_filament";
  const drag = (e: DragEvent, on: boolean) => {
    e.preventDefault();
    if (!disabled && s.over !== on) {
      s.over = on;
      zone.classList.toggle("drop-over", on);
    }
  };
  const zone = h(
    "label",
    {
      class: `drop-zone${disabled ? " drop-disabled" : ""}`,
      ondragenter: (e: DragEvent) => drag(e, true),
      ondragover: (e: DragEvent) => drag(e, true),
      ondragleave: (e: DragEvent) => drag(e, false),
      ondrop: (e: DragEvent) => {
        drag(e, false);
        const files = e.dataTransfer?.files;
        if (!disabled && files && files.length > 0) void addFiles(step, Array.from(files));
      },
    },
    h("span", { class: "block strong-650" }, label),
    h("span", { class: "block hint hint-faint mt-1" }, `or click to choose ${multiple ? "files" : "a file"} · ${types}`),
    h("input", {
      type: "file",
      class: "sr-only",
      accept: ACCEPT,
      multiple,
      disabled,
      "aria-label": label,
      onchange: (e: Event) => {
        const input = e.target as HTMLInputElement;
        const files = input.files ? Array.from(input.files) : [];
        input.value = "";
        void addFiles(step, files);
      },
    }),
  );
  return zone;
}

function pickedList(step: UploadStep): Child {
  const items = s.picked[step];
  if (items.length === 0) return null;
  return h(
    "ul",
    { class: "slot-list" },
    items.map((item) =>
      h(
        "li",
        { class: "slot slot-row" },
        h(
          "div",
          { class: "slot-text" },
          h("p", { class: "text-sm strong-600" }, item.presetName),
          h("p", { class: "hint hint-faint" }, item.file.name),
          item.message ? h("p", { class: `hint ${item.status === "error" ? "hint-danger" : "hint-faint"}` }, item.message) : null,
        ),
        h(
          "div",
          { class: "inline-row" },
          step !== "printer"
            ? h(
                "select",
                {
                  class: "input-base input-sm input-auto",
                  "aria-label": `Where ${item.presetName} goes`,
                  disabled: item.status === "sending" || item.status === "sent",
                  onchange: (e: Event) => {
                    item.slot = (e.target as HTMLSelectElement).value as ProfileSlot | "";
                    render();
                  },
                },
                h("option", { value: "", selected: !item.slot }, "Choose…"),
                open(step).map((r) => h("option", { value: r.slot, selected: item.slot === r.slot }, r.label.replace(/^(Process|Filament) · /, ""))),
              )
            : null,
          item.status === "sending" ? hint("Uploading…") : item.status === "sent" ? hint("Uploaded — test-slicing below") : null,
          item.status !== "sent" && item.status !== "sending"
            ? button("Remove", () => {
                s.picked[step] = s.picked[step].filter((x) => x !== item);
                render();
              }, { ghost: true })
            : null,
        ),
      ),
    ),
  );
}

/** Each slot as it stands: what's live, a test in progress, the last failure.
 *  Compact: only the slots with something of the owner's in them (and the
 *  printer), the rest summed up in one line. */
function slotList(rows: SlotRow[], compact = true): Child {
  const own = (r: SlotRow) => r.slot === "machine" || Boolean(r.live || r.testing || r.fromFolder || r.lastError);
  const shown = compact ? rows.filter(own) : rows;
  const hidden = rows.filter((r) => !shown.includes(r));
  const restFilaments = hidden.filter((r) => r.slot.startsWith("filament:")).length;
  const restOther = hidden.length - restFilaments;
  if (shown.length === 0 && hidden.length === 0) return null;
  return h(
    "div",
    { class: "stack-2" },
    shown.length > 0
      ? h(
          "ul",
          { class: "slot-list" },
          shown.map((r) =>
            h(
              "li",
              { class: "slot" },
              h("p", { class: "text-sm strong-600" }, r.label),
              h(
                "p",
                { class: "hint hint-faint" },
                r.live
                  ? h("span", { class: "muted" }, r.live.presetName)
                  : r.slot === "machine" && !s.profiles.printer.ready
                    ? "Not set up yet"
                    : r.slot.startsWith("filament:")
                      ? "No preset yet — not on sale"
                      : "The printer's own preset",
                r.live?.testGrams != null ? ` · test cube ${r.live.testGrams.toFixed(1)} g` : "",
                r.testing ? h("span", { class: "accent" }, " · test-slicing…") : null,
                r.fromFolder ? h("span", { class: "accent" }, " · from the profiles folder") : null,
              ),
              r.lastError ? h("p", { class: "hint hint-danger" }, `Didn't pass, so nothing changed: ${r.lastError}`) : null,
            ),
          ),
        )
      : null,
    restOther > 0 ? note(`${restOther} more ${restOther === 1 ? "process uses its" : "processes use their"} preset from the printer.`) : null,
    restFilaments > 0
      ? note(`${restFilaments} more ${restFilaments === 1 ? "material has" : "materials have"} no preset yet, so ${restFilaments === 1 ? "it isn't" : "they aren't"} on sale.`)
      : null,
  );
}

/** Pick the printer from OrcaSlicer's list: saved as a server setting, which
 *  restarts the shop with that printer's profiles; the tour resumes at the
 *  filaments (the printer's own processes come with it). */
function listedPrinter(): Child[] {
  const l = s.listed;
  const busy = l.state === "saving" || l.state === "restarting";
  return [
    h("p", { class: "text-sm muted" }, "Find your printer: its own OrcaSlicer machine and process presets are set up for you. Only single-nozzle, 0.4 mm setups are listed; for anything else, upload your own preset."),
    printerPicker(picker, l.machine, (m) => {
      l.machine = m;
      render();
    }, () => render(), busy),
    checkbox("It has an AMS, MMU or tool changer (automatic multicolour)", l.multi, (on) => (l.multi = on), { disabled: busy }),
    h(
      "div",
      { class: "editor-actions" },
      button(
        "Use this printer",
        async () => {
          l.state = "restarting";
          l.error = null;
          render();
          const { error, slow } = await saveServerSettings({ printer: { machine: l.machine, multiMaterial: l.multi, displayName: "" } });
          if (error) {
            l.error = error;
            l.state = "idle";
          } else if (slow) l.state = "slow";
          else {
            location.assign("/admin/setup?step=filament");
            return;
          }
          render();
        },
        { disabled: !l.machine, busy, busyText: "Setting up the printer…" },
      ),
      l.state === "restarting" ? hint("The shop restarts with its profiles — about half a minute.") : l.state === "slow" ? hint("This is taking a while. Reload the page in a minute.") : null,
      l.error ? hint(l.error, "danger", "alert") : null,
    ),
  ];
}

// ------------------------------------------------------------ shop details

type ShopKey = "brandName" | "city" | "quotationPrefix" | "whatsappNumber" | "email" | "phone" | "address";
const SHOP_FIELDS: { key: ShopKey; label: string; hint?: string; max: number; multiline?: boolean; required?: boolean }[] = [
  { key: "brandName", label: "Shop name", hint: "Header, page titles, PDFs and messages.", max: SITE_PROFILE_LIMITS.brandName, required: true },
  { key: "city", label: "City", hint: "“3D printing · City” and pickup copy.", max: SITE_PROFILE_LIMITS.city },
  { key: "quotationPrefix", label: "Quotation initials", hint: "2–5 capital letters: AP-2026-0001.", max: 5 },
  { key: "whatsappNumber", label: "WhatsApp number", hint: "With country code, e.g. 919876543210. Quotes hand off here.", max: 20 },
  { key: "email", label: "Contact email", max: SITE_PROFILE_LIMITS.email },
  { key: "phone", label: "Phone", max: SITE_PROFILE_LIMITS.phone },
  { key: "address", label: "Address", hint: "Shown on the contact page.", max: SITE_PROFILE_LIMITS.address, multiline: true },
];

const base = data.profile ?? DEFAULT_SITE_PROFILE;
// The neutral default name isn't the owner's choice: start them on a blank.
const fresh = base.brandName === DEFAULT_SITE_PROFILE.brandName;
const shop = {
  form: {
    brandName: fresh ? "" : base.brandName,
    city: base.city,
    quotationPrefix: fresh ? "" : base.quotationPrefix,
    whatsappNumber: base.contact.whatsappNumber,
    email: base.contact.email,
    phone: base.contact.phone,
    address: base.contact.address,
  } as Record<ShopKey, string>,
  // Initials follow the name until the owner types their own.
  ownInitials: !fresh,
  siteAddress: data.server.settings.siteAddress,
  saving: false,
  restarting: false,
  error: null as string | null,
};
const addressEditable = data.server.editable && !data.server.locked.siteAddress;
const invalidFields = () =>
  new Set(SHOP_FIELDS.filter((f) => !siteProfileFieldSchemas[f.key].safeParse(shop.form[f.key].trim()).success).map((f) => f.key));

async function saveShop(): Promise<void> {
  if (invalidFields().size > 0) return;
  shop.saving = true;
  shop.error = null;
  render();
  try {
    const result = await api<SiteProfile>("/api/admin/site", {
      method: "PUT",
      json: {
        ...base,
        brandName: shop.form.brandName.trim(),
        city: shop.form.city.trim(),
        quotationPrefix: shop.form.quotationPrefix.trim().toUpperCase(),
        contact: {
          whatsappNumber: shop.form.whatsappNumber.trim(),
          email: shop.form.email.trim(),
          phone: shop.form.phone.trim(),
          address: shop.form.address.trim(),
        },
      },
    });
    if (!result.ok || !result.data) {
      shop.error = messageOf(result, "Saving the shop's details failed.");
      return;
    }
    s.shopName = result.data.brandName;
    // The web address is a server setting: saving it restarts the shop.
    if (addressEditable && shop.siteAddress.trim() !== data.server.settings.siteAddress) {
      shop.restarting = true;
      render();
      const { error } = await saveServerSettings({ siteAddress: shop.siteAddress.trim() });
      shop.restarting = false;
      if (error) {
        shop.error = error;
        return;
      }
      // A new address may be a new origin: carry on there.
      const next = shop.siteAddress.trim();
      if (next && new URL(next).origin !== location.origin) {
        location.assign(`${next}/admin/setup?step=done`);
        return;
      }
    }
    go(steps().indexOf("shop") + 1);
  } finally {
    shop.saving = false;
    render();
  }
}

function shopDetails(): Child[] {
  const invalid = invalidFields();
  return [
    h("p", { class: "text-sm muted" }, "How the shop introduces itself. Only the name is required; the rest, and the accent colour, can be changed any time in Site."),
    addressEditable
      ? h(
          "label",
          { class: "afield" },
          h("span", { class: "afield-name" }, "Web address"),
          h("span", { class: "afield-aside" }, "What customers type, e.g. https://print.example.com. Optional for now."),
          h("input", {
            type: "url",
            class: "input-base input-sm",
            value: shop.siteAddress,
            placeholder: "https://print.example.com",
            oninput: (e: Event) => (shop.siteAddress = (e.target as HTMLInputElement).value),
          }),
        )
      : null,
    h(
      "div",
      { class: "setup-grid" },
      SHOP_FIELDS.map((f) => {
        // A blank name (and the initials that follow it) is the hint below, not an error.
        const bad = invalid.has(f.key) && !(shop.form.brandName.trim() === "" && (f.key === "brandName" || f.key === "quotationPrefix"));
        const attrs = {
          class: `input-base input-sm${bad ? " invalid" : ""}`,
          value: shop.form[f.key],
          maxlength: f.max,
          required: !!f.required,
          "aria-invalid": bad,
          "data-k": `shop-${f.key}`,
          oninput: (e: Event) => {
            const value = (e.target as HTMLInputElement).value;
            if (f.key === "quotationPrefix") shop.ownInitials = true;
            shop.form[f.key] = value;
            if (f.key === "brandName" && !shop.ownInitials) shop.form.quotationPrefix = value.trim() ? initialsFor(value) : "";
            render();
          },
        };
        return h(
          "label",
          { class: `afield${f.multiline ? " span-2" : ""}` },
          h("span", { class: "afield-name" }, f.label),
          f.hint ? h("span", { class: "afield-aside" }, f.hint) : null,
          f.multiline ? h("textarea", { rows: 2, ...attrs }) : h("input", { type: "text", ...attrs }),
        );
      }),
    ),
    h(
      "div",
      { class: "editor-actions" },
      button("Save and continue", () => void saveShop(), {
        disabled: invalid.size > 0,
        busy: shop.saving,
        busyText: shop.restarting ? "Applying the web address…" : "Saving…",
      }),
      invalid.size > 0 ? hint(invalid.has("brandName") ? "Give the shop a name to continue." : "Check the highlighted fields.") : null,
      shop.error ? hint(shop.error, "danger", "alert") : null,
    ),
  ];
}

// ------------------------------------------------------------------ frame

function view(): Child[] {
  const all = steps();
  if (!all.includes(s.step)) s.step = "welcome";
  const at = all.indexOf(s.step);
  const step = s.step;
  const printerOk = printerSet();
  const blocked = (step === "printer" && !printerOk) || (step === "filament" && !filamentSet());

  let body: Child[];
  if (step === "welcome") body = welcome(all);
  else if (isUploadStep(step)) {
    const listed = step === "printer" && canPickListed && s.printerSource === "list";
    body = [
      step === "printer" && canPickListed
        ? h(
            "div",
            { class: "inline-row", role: "radiogroup", "aria-label": "Where your printer comes from" },
            (
              [
                ["list", "Pick it from OrcaSlicer's list"],
                ["own", "Upload my own OrcaSlicer preset"],
              ] as const
            ).map(([value, label]) =>
              h(
                "button",
                {
                  type: "button",
                  role: "radio",
                  class: `chip${s.printerSource === value ? " chip-on" : ""}`,
                  "aria-checked": s.printerSource === value,
                  onclick: () => {
                    s.printerSource = value;
                    render();
                  },
                },
                label,
              ),
            ),
          )
        : null,
      listed
        ? listedPrinter()
        : [
            uploadIntro(step),
            dropZone(step),
            open(step).length === 0 ? note("All of these come from the profiles folder on the server.") : null,
            pickedList(step),
            step !== "printer" && s.picked[step].some((x) => x.status === "ready" || x.status === "error")
              ? button("Upload and test", () => void sendItems(step, s.picked[step]))
              : null,
            step === "printer" && s.picked.printer.some((x) => x.status === "error") ? button("Try again", () => void sendItems("printer", s.picked.printer)) : null,
            slotList(slotsFor(step)),
            blocked
              ? note(
                  step === "printer"
                    ? "The shop can't quote without its printer, so this step comes first. You can carry on while it test-slices."
                    : "No material comes with a preset, so the shop needs at least one of yours to sell anything. You can carry on while it test-slices.",
                )
              : null,
          ],
    ];
  } else if (step === "shop") body = shopDetails();
  else {
    const liveFilament = s.profiles.slots.some((r) => r.slot.startsWith("filament:") && r.live);
    body = [
      h("p", { class: "text-sm muted" }, h("b", null, s.shopName), " is set up. Here's what quotes slice with; change any of it later in Filament → Slicer profiles, and the shop's details in Site."),
      slotList(s.profiles.slots),
      s.profiles.busy ? h("p", { class: "hint accent" }, "Still test-slicing — you can finish now; it carries on.") : null,
      !s.profiles.printer.ready || !liveFilament
        ? note("Customers can get quotes as soon as your printer and a filament pass their test slices. Then switch each material you sell on under Filament.")
        : note("Switch each material you sell on under Filament: only those with a preset can be."),
    ];
  }

  return [
    h("h1", { class: "section-title" }, "Set up your shop"),
    h(
      "ol",
      { class: "setup-steps", "aria-label": "Setup steps" },
      all.map((x, i) =>
        h(
          "li",
          null,
          h(
            "button",
            {
              type: "button",
              class: `chip${x === step ? " chip-on" : ""}${i < at ? " chip-done" : ""}`,
              "aria-current": x === step ? "step" : false,
              // Past the printer only once there is one.
              disabled: !printerOk && all.includes("printer") && i > all.indexOf("printer"),
              onclick: () => {
                s.step = x;
                render();
              },
            },
            `${i + 1}. ${STEP_TITLE[x]}`,
          ),
        ),
      ),
    ),
    h("section", { class: "tile setup-body stack-4" }, body, s.error ? hint(s.error, "danger", "alert") : null),
    h(
      "div",
      { class: "editor-actions mt-4" },
      at > 0 ? button("Back", () => go(at - 1), { ghost: true }) : null,
      step === "welcome"
        ? button("Start", () => go(at + 1))
        : step === "done"
          ? button("Finish", () => void finish(), { busy: s.finishing, busyText: "Saving…" })
          : step === "shop"
            ? null
            : button(isUploadStep(step) && s.picked[step].length === 0 && !blocked ? "Skip" : "Next", () => go(at + 1), { disabled: blocked }),
      step !== "done" ? h("button", { type: "button", class: "link-quiet", disabled: s.finishing, onclick: () => void finish() }, "Skip setup — I'll do this later") : null,
    ),
  ];
}

const picker = newPicker(() => render());
const render = renderer(root, view);
setProfiles(s.profiles);
