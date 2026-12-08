/**
 * A model's print settings: material (with the "help me choose" helper),
 * colour, layer height, supports, infill and quantity. Built once per ready
 * model and updated in place, so focus stays where the customer left it.
 */
import {
  defaultLayerHeight,
  describePick,
  groupColours,
  INFILL_MAX_PCT,
  INFILL_MIN_PCT,
  layerHeightLabel,
  materialName,
  MAX_QUANTITY,
  pickMaterial,
  SUPPORT_MODES,
  swatchBackground,
  type LayerHeightUm,
  type MaterialId,
  type ModelConfig,
  type NeedId,
  type PublicMaterial,
  type PublicMaterialHelper,
} from "@print/shared";
import type { PublicCatalog } from "./catalog";
import { attr, h, iconEl, text } from "./dom";
import { updateConfig, type QuoteModel } from "./store";

/** Past this many enabled materials a segmented control no longer fits a phone. */
const MAX_SEGMENTED_MATERIALS = 3;

const MATERIAL_INFO =
  "PLA is stiff and easy to print — ideal for prototypes, models and display pieces. PETG is tougher and more heat- and moisture-resistant — better for functional or outdoor parts.";
const PREMIUM_INFO =
  " Aesthetic PLA covers silk, matte, metallic, starlight, glow and wood finishes; the carbon-fibre and premium PETG tiers suit stiff functional parts and translucent pieces. Each is charged at its own per-gram rate.";
const PREMIUM_TIERS: readonly MaterialId[] = ["PLA_AESTHETIC", "PLA_CF", "PETG_PREMIUM"];
const ENGINEERING_INFO =
  " ABS and ASA handle heat best (around 95–100 °C) and are tough enough for functional parts; ASA also resists sun and weather, so it is the pick for outdoor parts that must last.";
const ENGINEERING_TIERS: readonly MaterialId[] = ["ABS", "ASA"];
const FLEXIBLE_INFO =
  " TPU is flexible and rubber-like — for phone cases, gaskets, bumpers and grips. It prints slowly and in one colour per part.";
const FLEXIBLE_TIERS: readonly MaterialId[] = ["TPU"];

const LAYER_HEIGHT_INFO: Record<LayerHeightUm, string> = {
  120: "0.12 mm gives the finest detail but prints slowest",
  160: "0.16 mm balances detail and print time",
  200: "0.20 mm is the fastest and most economical, with more visible layer lines",
};

const COLOUR_INFO =
  "The filament colour your part is printed in. Colour has no effect on the price — ask on WhatsApp if you'd like a colour that isn't listed.";
const SUPPORT_INFO =
  "Temporary scaffolding printed under steep overhangs so they don't droop or fail. Turning supports off can lower the price, but parts with overhangs may fail to print without them. Leave this on Auto because it adds supports only where the model actually needs them.";
const SUPPORT_LOCKED_INFO =
  " Support mode is locked because this 3MF plate included support instructions. We keep it as imported so the generated print matches the file's intended setup.";

const SUPPORT_LABEL: Record<(typeof SUPPORT_MODES)[number], string> = { auto: "Auto", off: "Off", always: "Always" };

/** What the layer-height tip says about the heights this shop offers. */
function layerHeightInfo(offered: readonly LayerHeightUm[], fallback: LayerHeightUm): string {
  if (offered.length === 1) return `The thickness of each printed layer. Every part is printed at ${layerHeightLabel(offered[0]!)}.`;
  const parts = offered.map((um) => (um === fallback ? `${LAYER_HEIGHT_INFO[um]} (the default)` : LAYER_HEIGHT_INFO[um]));
  return `The thickness of each printed layer. ${parts.join("; ")}.`;
}

type SourceKey = "material" | "layerHeightUm" | "infillPct" | "supports";

function sourceNotice(key: SourceKey, config: ModelConfig, sourceConfig?: Partial<ModelConfig>): string {
  const sourceValue = sourceConfig?.[key];
  if (sourceValue === undefined || config[key] === sourceValue) return "";
  return `Changed from the 3MF profile (${sourceValueLabel(key, sourceValue)}). This may print differently than the uploaded file intended.`;
}

function sourceValueLabel(key: SourceKey, value: unknown): string {
  if (key === "layerHeightUm" && typeof value === "number") return `${(value / 1000).toFixed(2)}mm`;
  if (key === "infillPct" && typeof value === "number") return `${value}%`;
  if (key === "material" && typeof value === "string") return materialName(value);
  if (key === "supports" && typeof value === "string") {
    return value in SUPPORT_LABEL ? SUPPORT_LABEL[value as keyof typeof SUPPORT_LABEL] : value;
  }
  return String(value);
}

let fieldIds = 0;

/** A labelled settings field: caption (+ info tip), control, optional notice. */
function field(label: string, info: string | null, control: HTMLElement) {
  const id = `qf-${++fieldIds}`;
  const caption = h("span", { class: "q-label" }, h("span", { id }, label), info ? infoTip(label, info) : null);
  const notice = h("span", { class: "q-notice", hidden: true });
  const el = h("div", { class: "q-field", role: "group", "aria-labelledby": id }, caption, control, notice);
  return {
    el,
    caption: caption.firstElementChild as HTMLElement,
    setNotice(value: string) {
      text(notice, value);
      notice.hidden = !value;
    },
  };
}

/** A tap/click info affordance next to a setting label. Opens a small popover
 *  explaining the option; closes on outside click, Escape or scroll. A
 *  popover rather than a hover-only tooltip so it works on touch devices too,
 *  attached to <body> with fixed positioning so the card's overflow clip can't
 *  cut it off. It flips above the icon near the viewport bottom and clamps
 *  horizontally so it never runs off-screen. */
export function infoTip(label: string, info: string): HTMLButtonElement {
  let pop: HTMLSpanElement | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanup: (() => void) | null = null;

  const close = () => {
    clearTimeout(hoverTimer);
    pop?.remove();
    pop = null;
    cleanup?.();
    cleanup = null;
    attr(button, "aria-expanded", "false");
  };
  const open = () => {
    clearTimeout(hoverTimer);
    if (pop) return;
    pop = h("span", { role: "tooltip", class: "q-tip" }, info);
    pop.addEventListener("mouseenter", open);
    pop.addEventListener("mouseleave", closeSoon);
    document.body.appendChild(pop);
    const b = button.getBoundingClientRect();
    const half = 116;
    const margin = 12;
    const left = Math.max(margin + half, Math.min(window.innerWidth - margin - half, b.left + b.width / 2));
    const above = b.bottom + 8 + 170 > window.innerHeight;
    pop.style.top = `${above ? b.top - 8 : b.bottom + 8}px`;
    pop.style.left = `${left}px`;
    pop.style.transform = above ? "translate(-50%, -100%)" : "translateX(-50%)";
    attr(button, "aria-expanded", "true");

    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (button.contains(t) || pop?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    cleanup = () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  };
  // Leaving the icon or popover closes after a short grace period, so the
  // pointer can travel from one to the other.
  const closeSoon = () => {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(close, 120);
  };

  const button = h(
    "button",
    {
      type: "button",
      class: "q-info",
      "aria-label": `What is ${label.toLowerCase()}?`,
      "aria-expanded": "false",
      onclick: (e: MouseEvent) => {
        e.preventDefault();
        if (pop) close();
        else open();
      },
      onmouseenter: open,
      onmouseleave: closeSoon,
    },
    iconEl("info", "q-info-icon", 2),
  );
  return button;
}

/** Pill-shaped radio-like buttons (aria-pressed). */
function segmented<T extends string | number>(options: { value: T; label: string }[], onChange: (v: T) => void) {
  const buttons = options.map((o) =>
    h("button", { type: "button", class: "q-seg-btn", "aria-pressed": "false", onclick: () => onChange(o.value) }, o.label),
  );
  const el = h("div", { class: "q-seg", role: "group" }, buttons);
  return {
    el,
    update(value: T, disabled: readonly T[] = []) {
      options.forEach((o, i) => {
        const b = buttons[i]!;
        attr(b, "aria-pressed", o.value === value ? "true" : "false");
        b.disabled = disabled.includes(o.value);
      });
    },
  };
}

/** "Help me choose": the customer ticks what matters for the part and the
 *  material the shop rates best on those needs is selected for them, with one
 *  line saying why. Changing the material by hand drops the line, since it no
 *  longer describes what's selected. */
function materialHelper(
  helper: PublicMaterialHelper,
  materials: readonly PublicMaterial[],
  rates: Partial<Record<MaterialId, { sellPerGramPaise: number }>>,
  onPick: (id: MaterialId) => void,
) {
  const selected = new Set<NeedId>();
  let picked: { id: MaterialId; reason: string } | null = null;
  let noMatch = false;
  let current: MaterialId | null = null;
  const panelId = `qh-${++fieldIds}`;

  const status = h("p", { class: "q-helper-status", role: "status", "aria-live": "polite" });
  const renderStatus = () => {
    const reason = picked && picked.id === current ? picked.reason : null;
    text(status, reason ? `We picked ${reason}.` : noMatch ? "None of our materials is made for that — ask us on WhatsApp." : "");
  };

  const needs = helper.needs.map((need) => {
    const b = h(
      "button",
      {
        type: "button",
        class: "q-need",
        "aria-pressed": "false",
        onclick: () => {
          if (selected.has(need.id)) selected.delete(need.id);
          else selected.add(need.id);
          attr(b, "aria-pressed", selected.has(need.id) ? "true" : "false");
          const next = helper.needs.map((n) => n.id).filter((id) => selected.has(id));
          const candidates = materials.map((m) => ({ id: m.id, sellPerGramPaise: rates[m.id]?.sellPerGramPaise ?? 0 }));
          const pick = pickMaterial(next, candidates, helper.scores);
          noMatch = next.length > 0 && pick === null;
          if (!pick) {
            picked = null;
          } else {
            const name = materials.find((m) => m.id === pick.id)?.name ?? pick.id;
            picked = { id: pick.id, reason: describePick(pick, name, helper.needs) };
            if (pick.id !== current) {
              current = pick.id;
              onPick(pick.id);
            }
          }
          renderStatus();
        },
      },
      h("span", { class: "q-need-label" }, need.label),
      need.description ? h("span", { class: "q-need-desc" }, need.description) : null,
    );
    return b;
  });

  const panel = h(
    "div",
    { id: panelId, class: "q-helper-panel", hidden: true },
    h("p", { class: "text-xs muted" }, "Tick what matters for this part; we'll pick the material for you."),
    h("div", { class: "q-needs", role: "group", "aria-label": "What matters for this part" }, needs),
    status,
  );
  const toggle = h(
    "button",
    {
      type: "button",
      class: "q-helper-toggle",
      "aria-expanded": "false",
      "aria-controls": panelId,
      onclick: () => {
        panel.hidden = !panel.hidden;
        attr(toggle, "aria-expanded", panel.hidden ? "false" : "true");
      },
    },
    iconEl("sparkles", "icon-xs", 1.8),
    "Not sure which material? Help me choose",
    iconEl("chevronDown", "icon-xs q-chevron", 2),
  );
  return {
    el: h("div", { class: "q-helper" }, toggle, panel),
    update(material: MaterialId) {
      current = material;
      renderStatus();
    },
  };
}

export interface SettingsPanel {
  el: HTMLElement;
  update(model: QuoteModel): void;
}

export function settingsPanel(initial: QuoteModel, catalog: PublicCatalog): SettingsPanel {
  const key = initial.key;
  const server = initial.server!;
  const locked = server.lockedConfig;
  const supportLocked = locked?.supports === true;
  const set = (patch: Partial<ModelConfig>) => updateConfig(key, patch);
  let config = initial.config;

  const enabledMaterials = catalog.materials.filter((m) => m.enabled);
  const layerHeights = catalog.layerHeights;
  const fallbackLayer = defaultLayerHeight(layerHeights);
  const anyEnabled = (ids: readonly MaterialId[]) => enabledMaterials.some((m) => ids.includes(m.id));
  const materialInfo =
    MATERIAL_INFO +
    (anyEnabled(PREMIUM_TIERS) ? PREMIUM_INFO : "") +
    (anyEnabled(ENGINEERING_TIERS) ? ENGINEERING_INFO : "") +
    (anyEnabled(FLEXIBLE_TIERS) ? FLEXIBLE_INFO : "");
  const enabledColours = (material: MaterialId) =>
    (catalog.materials.find((m) => m.id === material)?.colours ?? []).filter((c) => c.enabled);

  const chooseMaterial = (v: MaterialId) => {
    const nextColours = enabledColours(v);
    const firstColour = nextColours[0]?.id;
    const keepColour = nextColours.some((c) => c.id === config.colour);
    set({ material: v, ...(keepColour || firstColour === undefined ? {} : { colour: firstColour }) });
  };

  // Material
  let materialSelect: HTMLSelectElement | null = null;
  let materialSeg: ReturnType<typeof segmented<MaterialId>> | null = null;
  if (enabledMaterials.length > MAX_SEGMENTED_MATERIALS) {
    materialSelect = h(
      "select",
      { class: "input-base text-sm", "aria-label": "Material", onchange: () => chooseMaterial(materialSelect!.value as MaterialId) },
      enabledMaterials.map((m) => h("option", { value: m.id }, m.name)),
    );
  } else {
    materialSeg = segmented(enabledMaterials.map((m) => ({ value: m.id, label: m.name })), chooseMaterial);
  }
  const materialField = field("Material", materialInfo, (materialSelect ?? materialSeg!.el) as HTMLElement);

  const showHelper = !!catalog.helper && catalog.helper.needs.length > 0 && enabledMaterials.length > 1 && locked?.material !== true;
  const helper = showHelper ? materialHelper(catalog.helper!, enabledMaterials, catalog.pricing.materials, chooseMaterial) : null;

  // Colour: swatches rebuilt when the material changes.
  const colourBox = h("div");
  const colourField = field("Colour", COLOUR_INFO, colourBox);
  let colourFor: string | null = null;
  let swatches: { id: string; el: HTMLButtonElement }[] = [];
  const colourName = h("span", { class: "q-colour-name" });
  const renderColours = () => {
    const options = enabledColours(config.material);
    if (options.length === 0) {
      swatches = [];
      colourBox.replaceChildren(h("p", { class: "text-sm muted" }, "No colours available — please ask on WhatsApp."));
      return;
    }
    swatches = [];
    const groups = groupColours(options).map(({ group, colours }) =>
      h(
        "div",
        null,
        group ? h("span", { class: "q-swatch-group" }, group) : null,
        h(
          "div",
          { class: "q-swatches" },
          colours.map((o) => {
            const el = h("button", {
              type: "button",
              class: "q-swatch",
              "aria-pressed": "false",
              "aria-label": o.name,
              title: o.name,
              onclick: () => set({ colour: o.id }),
            });
            el.style.background = swatchBackground(o);
            swatches.push({ id: o.id, el });
            return el;
          }),
        ),
      ),
    );
    colourBox.replaceChildren(h("div", { class: "q-swatch-groups", role: "group", "aria-label": "Colour" }, groups), colourName);
  };

  // Layer height
  const layerSeg =
    layerHeights.length > 1
      ? segmented(layerHeights.map((um) => ({ value: um, label: `${(um / 1000).toFixed(2)}mm` })), (v) => set({ layerHeightUm: v }))
      : null;
  const layerField = field(
    "Layer height",
    layerHeightInfo(layerHeights, fallbackLayer),
    layerSeg?.el ?? h("span", { class: "q-fixed" }, layerHeightLabel(layerHeights[0]!)),
  );

  // Supports
  const supportSeg = segmented(
    SUPPORT_MODES.map((s) => ({ value: s, label: SUPPORT_LABEL[s] })),
    (v) => set({ supports: v }),
  );
  const supportField = field("Supports", SUPPORT_INFO + (supportLocked ? SUPPORT_LOCKED_INFO : ""), supportSeg.el);

  // Infill
  const range = h("input", {
    type: "range",
    min: INFILL_MIN_PCT,
    max: INFILL_MAX_PCT,
    step: 5,
    class: "range-accent q-range",
    oninput: () => set({ infillPct: Number(range.value) }),
  });
  const infillField = field("Infill", null, range);

  // Quantity
  const clamp = (n: number) => Math.max(1, Math.min(MAX_QUANTITY, n));
  const qty = h("input", {
    type: "number",
    min: 1,
    max: MAX_QUANTITY,
    "aria-label": "Quantity",
    class: "q-qty",
    oninput: () => set({ quantity: clamp(Number(qty.value) || 1) }),
  });
  const dec = h("button", { type: "button", class: "q-step", "aria-label": "Decrease quantity", onclick: () => set({ quantity: clamp(config.quantity - 1) }) }, "−");
  const inc = h("button", { type: "button", class: "q-step", "aria-label": "Increase quantity", onclick: () => set({ quantity: clamp(config.quantity + 1) }) }, "+");
  const quantityField = field("Quantity", null, h("div", { class: "q-stepper" }, dec, qty, inc));

  const el = h(
    "div",
    { class: "q-settings" },
    helper?.el,
    materialField.el,
    colourField.el,
    layerField.el,
    supportField.el,
    infillField.el,
    quantityField.el,
  );

  const update = (model: QuoteModel) => {
    config = model.config;
    if (materialSelect && materialSelect.value !== config.material) materialSelect.value = config.material;
    materialSeg?.update(config.material);
    helper?.update(config.material);
    materialField.setNotice(sourceNotice("material", config, server.sourceConfig));

    if (colourFor !== config.material) {
      colourFor = config.material;
      renderColours();
    }
    for (const s of swatches) attr(s.el, "aria-pressed", s.id === config.colour ? "true" : "false");
    text(colourName, enabledColours(config.material).find((c) => c.id === config.colour)?.name ?? "—");

    layerSeg?.update(config.layerHeightUm);
    if (layerSeg) layerField.setNotice(sourceNotice("layerHeightUm", config, server.sourceConfig));

    supportSeg.update(config.supports, supportLocked ? SUPPORT_MODES.filter((s) => s !== config.supports) : []);
    supportField.setNotice(sourceNotice("supports", config, server.sourceConfig));

    text(infillField.caption, `Infill · ${config.infillPct}%`);
    if (range.value !== String(config.infillPct)) range.value = String(config.infillPct);
    attr(range, "aria-label", `Infill density ${config.infillPct} percent`);
    infillField.setNotice(sourceNotice("infillPct", config, server.sourceConfig));

    // Leave the box alone while it is being typed in (an empty box is not 1).
    if (document.activeElement !== qty && qty.value !== String(config.quantity)) qty.value = String(config.quantity);
    dec.disabled = config.quantity <= 1;
    inc.disabled = config.quantity >= MAX_QUANTITY;

    // Keep the selection valid against what the shop offers: fall back to the
    // first enabled material / offered layer height / enabled colour. Deferred,
    // as the store is mid-notification.
    const fix: Partial<ModelConfig> = {};
    if (enabledMaterials.length > 0 && !enabledMaterials.some((m) => m.id === config.material)) fix.material = enabledMaterials[0]!.id;
    if (!layerHeights.includes(config.layerHeightUm)) fix.layerHeightUm = fallbackLayer;
    const colours = enabledColours(fix.material ?? config.material);
    if (colours.length > 0 && !colours.some((c) => c.id === config.colour)) fix.colour = colours[0]!.id;
    if (Object.keys(fix).length > 0) queueMicrotask(() => set(fix));
  };
  qty.addEventListener("blur", () => {
    qty.value = String(config.quantity);
  });

  update(initial);
  return { el, update };
}
