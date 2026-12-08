/**
 * Admin → Filament → Rates: every rate the site uses, in rupees rather than
 * paise, laid out so what customers see sits beside what it really costs the
 * shop. Saves the whole set at once; the server refuses any out-of-range value
 * and names it.
 */
import {
  CUSTOM_MATERIAL_IDS,
  CUSTOM_MATERIAL_LINE,
  FILAMENT_LINE_LABELS,
  INTERNAL_COST,
  MATERIAL_IDS,
  MATERIAL_LINES,
  PRICING_BOUNDS,
  isCustomMaterial,
  materialName,
  spoolCostPerKgPaise,
  type CustomMaterialNames,
  type FilamentLine,
  type MaterialId,
  type PricingInput,
} from "@print/shared";
import { api, button, h, hint, messageOf, note, reloadPage, renderer, row, setDirty, type Child, type Editor } from "./kit";

/** Rupees for a paise value, ₹/kg for a per-gram paise value (the customer
 *  price), percent for a ratio, or as stored. */
type Unit = "rupees" | "rupeesPerKg" | "percent" | "plain";

interface FieldDef {
  key: string;
  label: string;
  unit: Unit;
  suffix?: string;
  /** Bound checked before sending, on the stored (paise/ratio) value. */
  bound: { safeParse: (v: unknown) => { success: boolean } };
}

const B = PRICING_BOUNDS;
const LINES = Object.keys(FILAMENT_LINE_LABELS) as FilamentLine[];
type NameOf = (material: MaterialId) => string;

function lineLabel(line: FilamentLine, nameOf: NameOf): string {
  const own = CUSTOM_MATERIAL_IDS.find((id) => CUSTOM_MATERIAL_LINE[id] === line);
  return own ? nameOf(own) : FILAMENT_LINE_LABELS[line];
}

const sellKey = (m: MaterialId) => `materials.${m}.sellPerGramPaise`;
const shownKey = (m: MaterialId) => `materials.${m}.costPerKgPaise`;
const spoolKey = (line: FilamentLine) => `internal.spoolListPriceInr.${line}`;

function fieldDefs(nameOf: NameOf): Record<string, FieldDef> {
  const list: FieldDef[] = [
    { key: "setupFeePaise", label: "Setup fee per order", unit: "rupees", bound: B.setupFeePaise },
    ...MATERIAL_IDS.flatMap((m): FieldDef[] => [
      { key: sellKey(m), label: `${nameOf(m)}: customers pay per kg`, unit: "rupeesPerKg", suffix: "/ kg", bound: B.sellPerGramPaise },
      // Nothing shows this to customers any more; kept so a save doesn't reset it.
      { key: shownKey(m), label: `${nameOf(m)}: filament cost`, unit: "rupees", bound: B.costPerKgPaise },
    ]),
    ...LINES.map((line): FieldDef => ({ key: spoolKey(line), label: `${lineLabel(line, nameOf)}: your spool`, unit: "plain", suffix: "₹ / kg list", bound: B.spoolListPriceInr })),
    { key: "electricityPerKwhPaise", label: "Electricity (shown)", unit: "rupees", suffix: "/ kWh", bound: B.electricityPerKwhPaise },
    { key: "internal.electricityPerKwhPaise", label: "Electricity (yours)", unit: "rupees", suffix: "/ kWh", bound: B.electricityPerKwhPaise },
    { key: "kwhPerHour", label: "Power draw (shown)", unit: "plain", suffix: "kWh / print-h", bound: B.kwhPerHour },
    { key: "internal.electricityKwhPerHour", label: "Power draw (yours)", unit: "plain", suffix: "kWh / print-h", bound: B.electricityKwhPerHour },
    { key: "maintenancePerGramPaise", label: "Maintenance (shown)", unit: "rupees", suffix: "/ g", bound: B.maintenancePerGramPaise },
    { key: "internal.maintenancePerHourPaise", label: "Maintenance (yours)", unit: "rupees", suffix: "/ print-h", bound: B.maintenancePerHourPaise },
    { key: "internal.gstRate", label: "GST on filament", unit: "percent", suffix: "%", bound: B.gstRate },
    { key: "internal.spoolShippingPaise", label: "Shipping per spool", unit: "rupees", bound: B.spoolShippingPaise },
    { key: "leadTime.printHoursPerDay", label: "Printing hours per day", unit: "plain", suffix: "h", bound: B.printHoursPerDay },
    { key: "leadTime.bufferDays", label: "Extra days (prep, QC, packing)", unit: "plain", suffix: "days", bound: B.bufferDays },
  ];
  return Object.fromEntries(list.map((f) => [f.key, f]));
}

function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], obj);
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
  o[keys.at(-1)!] = value;
}

/** Stored value → what the form shows. */
export function toText(value: unknown, unit: Unit): string {
  if (typeof value !== "number") return "";
  if (unit === "rupees") return String(value / 100);
  if (unit === "rupeesPerKg") return String(Math.round(value * 1000) / 100); // paise/g → ₹/kg
  if (unit === "percent") return String(Math.round(value * 10000) / 100);
  return String(value);
}

/** Form text → stored value, or undefined when it isn't a number. */
export function fromText(text: string, unit: Unit): number | undefined {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  if (unit === "rupees") return Math.round(n * 100);
  // ₹/kg → paise/g; the bound refuses anything finer than 0.1 paise
  if (unit === "rupeesPerKg") return Math.round(n * 100) / 1000;
  if (unit === "percent") return Math.round(n * 100) / 10000;
  return n;
}

export function mountRates(ed: Editor, pricing: PricingInput, materialNames: CustomMaterialNames | undefined): void {
  const nameOf: NameOf = (m) => materialName(m, materialNames);
  const defs = fieldDefs(nameOf);
  const s = {
    values: Object.fromEntries(Object.values(defs).map((f) => [f.key, toText(getPath(pricing, f.key), f.unit)])) as Record<string, string>,
    dirty: false,
    saving: false,
    error: null as string | null,
    showUnnamed: false,
  };

  const stored = (key: string) => fromText(s.values[key] ?? "", defs[key]!.unit);
  const invalidSet = () =>
    new Set(
      Object.values(defs)
        .filter((f) => {
          const v = stored(f.key);
          return v === undefined || !f.bound.safeParse(v).success;
        })
        .map((f) => f.key),
    );

  const save = async () => {
    s.saving = true;
    s.error = null;
    render();
    const body: Record<string, unknown> = {};
    for (const f of Object.values(defs)) setPath(body, f.key, fromText(s.values[f.key]!, f.unit));
    const result = await api("/api/admin/pricing", { method: "PUT", json: body });
    s.saving = false;
    if (!result.ok) s.error = messageOf(result, "Saving rates failed.");
    else {
      s.dirty = false;
      setDirty(ed.name, false);
      // The catalog shows each material's price per gram.
      reloadPage();
    }
    render();
  };

  const view = (): Child[] => {
    const invalid = invalidSet();
    const named = MATERIAL_IDS.filter((m) => !isCustomMaterial(m) || materialNames?.[m]?.name);
    const unnamed = MATERIAL_IDS.filter((m) => !named.includes(m));
    // Unnamed custom slots are off sale; tucked away unless one needs fixing.
    const unnamedBad = unnamed.some((m) => [sellKey(m), shownKey(m), ...MATERIAL_LINES[m].map(spoolKey)].some((k) => invalid.has(k)));
    const unnamedOpen = s.showUnnamed || unnamedBad;

    const gstRate = stored("internal.gstRate");
    const spoolShippingPaise = stored("internal.spoolShippingPaise");
    const costPerGram = (line: FilamentLine): number | null => {
      const list = stored(spoolKey(line));
      if (list === undefined || gstRate === undefined || spoolShippingPaise === undefined) return null;
      return spoolCostPerKgPaise(list, { ...INTERNAL_COST, gstRate, spoolShippingPaise }) / 1000;
    };

    const input = (key: string, wide = false) => {
      const f = defs[key]!;
      const bad = invalid.has(key);
      return h(
        "span",
        { class: "rate-field" },
        f.unit === "rupees" || f.unit === "rupeesPerKg" ? h("span", { class: "faint" }, "₹") : null,
        h("input", {
          inputmode: "decimal",
          class: `input-base input-num${wide ? " input-num-wide" : ""}${bad ? " invalid" : ""}`,
          value: s.values[key] ?? "",
          "aria-invalid": bad,
          "aria-label": f.label,
          oninput: (e: Event) => {
            s.values[key] = (e.target as HTMLInputElement).value;
            s.dirty = true;
            setDirty(ed.name, true);
            render();
          },
        }),
        f.suffix ? h("span", { class: "rate-suffix" }, f.suffix) : null,
      );
    };

    const dash = () => h("span", { class: "faint" }, "—");
    const costCell = (line: FilamentLine, m: MaterialId) => {
      const cost = costPerGram(line);
      if (cost === null) return dash();
      const sell = stored(sellKey(m));
      const under = sell !== undefined && cost >= sell;
      return h(
        "span",
        { class: `tabular ${under ? "danger" : "muted"}`, title: under ? "At or above what customers pay per gram" : null },
        `₹${(cost / 100).toFixed(2)}`,
        h("span", { class: "text-xs faint" }, " / g"),
        under ? h("span", { class: "text-xs" }, " · not covered") : null,
      );
    };
    const perGramCell = (m: MaterialId) => {
      const perGram = stored(sellKey(m));
      if (perGram === undefined || invalid.has(sellKey(m))) return dash();
      // A tenth of a paisa shows as a third decimal (₹3,499/kg → ₹3.499/g).
      const rupees = perGram / 100;
      return h(
        "span",
        { class: "tabular muted" },
        `₹${Number.isInteger(Math.round(perGram * 10) / 10) ? rupees.toFixed(2) : rupees.toFixed(3)}`,
        h("span", { class: "text-xs faint" }, " / g"),
      );
    };

    const materialRows = (m: MaterialId) => {
      const lines = MATERIAL_LINES[m];
      const single = lines.length === 1 ? lines[0]! : null;
      return [
        h(
          "tr",
          { class: "ruled" },
          h("th", { scope: "row" }, nameOf(m)),
          h("td", null, input(sellKey(m), true)),
          h("td", null, perGramCell(m)),
          h("td", { class: "split" }, single ? input(spoolKey(single), true) : null),
          h("td", null, single ? costCell(single, m) : null),
        ),
        single
          ? null
          : lines.map((line) =>
              h(
                "tr",
                null,
                h("th", { scope: "row", class: "sub-line" }, lineLabel(line, nameOf)),
                h("td"),
                h("td"),
                h("td", { class: "split" }, input(spoolKey(line), true)),
                h("td", null, costCell(line, m)),
              ),
            ),
      ];
    };

    return [
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend" }, "Materials"),
        note(
          "Type what customers pay per kg; every quote is grams × that rate (shown per gram beside it), plus one setup fee per order. Your spool prices and costs are never shown to customers: a gram costs you the list price + GST + shipping, ÷ 1000.",
        ),
        h("label", { class: "inline-row mt-3" }, h("span", { class: "muted text-sm" }, "Setup fee per order"), input("setupFeePaise")),
        h(
          "div",
          { class: "table-scroll mt-3", "data-scroll": true },
          h(
            "table",
            { class: "admin-table rates-table" },
            h(
              "thead",
              null,
              h("tr", null, h("th", { scope: "col" }, "Material"), h("th", { scope: "col", colspan: 2 }, "Customers see"), h("th", { scope: "col", colspan: 2, class: "split" }, "Your real cost")),
              h(
                "tr",
                null,
                h("th"),
                h("th", { scope: "col" }, "Price per kg"),
                h("th", { scope: "col" }, "Per gram"),
                h("th", { scope: "col", class: "split" }, "Spool (list)"),
                h("th", { scope: "col" }, "Filament per gram"),
              ),
            ),
            h(
              "tbody",
              null,
              named.map(materialRows),
              unnamed.length > 0
                ? h(
                    "tr",
                    { class: "ruled" },
                    h(
                      "td",
                      { colspan: 5 },
                      h(
                        "button",
                        {
                          type: "button",
                          class: "link-btn dotted",
                          "aria-expanded": unnamedOpen,
                          disabled: unnamedBad,
                          onclick: () => {
                            s.showUnnamed = !s.showUnnamed;
                            render();
                          },
                        },
                        `${unnamedOpen ? "Hide" : "Show"} ${unnamed.length} unnamed material slot${unnamed.length === 1 ? "" : "s"} (name them in Your own materials)`,
                      ),
                    ),
                  )
                : null,
              unnamedOpen ? unnamed.map(materialRows) : null,
            ),
          ),
        ),
      ),
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend" }, "Running costs"),
        note("The pricing page explains the rate with the left column; the profit estimate uses the right."),
        h(
          "div",
          { class: "table-scroll mt-3", "data-scroll": true },
          h(
            "table",
            { class: "admin-table rates-table running" },
            h("thead", null, h("tr", null, h("th"), h("th", { scope: "col" }, "Customers see"), h("th", { scope: "col", class: "split" }, "Your real cost"))),
            h(
              "tbody",
              null,
              (
                [
                  ["Electricity", "electricityPerKwhPaise", "internal.electricityPerKwhPaise"],
                  ["Printer power draw", "kwhPerHour", "internal.electricityKwhPerHour"],
                  ["Maintenance", "maintenancePerGramPaise", "internal.maintenancePerHourPaise"],
                  ["GST on filament", null, "internal.gstRate"],
                  ["Shipping per spool", null, "internal.spoolShippingPaise"],
                ] as const
              ).map(([label, shown, yours]) =>
                h("tr", { class: "ruled" }, h("th", { scope: "row" }, label), h("td", null, shown ? input(shown) : dash()), h("td", { class: "split" }, input(yours))),
              ),
            ),
          ),
        ),
      ),
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend" }, "Lead time"),
        note("Drives the “ready by” date on every quote."),
        h(
          "div",
          { class: "form-grid cols-2 mt-3" },
          (["leadTime.printHoursPerDay", "leadTime.bufferDays"] as const).map((key) =>
            h("label", { class: "lead-row" }, h("span", { class: "muted min-w-0" }, defs[key]!.label), input(key)),
          ),
        ),
      ),
      row(
        button("Save rates", save, { disabled: !s.dirty || invalid.size > 0, busy: s.saving, busyText: "Saving…" }),
        invalid.size > 0
          ? hint(`${invalid.size} value${invalid.size === 1 ? " is" : "s are"} missing or out of range.`, "danger")
          : s.dirty && !s.saving
            ? hint("Unsaved changes — new quotes use the new rates; submitted quotations keep theirs.")
            : null,
        s.error ? hint(s.error, "danger") : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}
