/**
 * Admin → Filament → Catalog: switch materials and, per material, each colour
 * on or off — the supplier palette plus colours the admin defines by hex code
 * (the only kind ABS and ASA have) — and the layer heights customers may pick.
 * Saves the whole availability blob at once. Each material folds away
 * (switched-off ones start folded), and the filter narrows every material at
 * once — All/None then act on just the matching colours.
 */
import {
  CUSTOM_COLOUR_GROUP,
  CUSTOM_COLOUR_NAME_MAX,
  HEX_COLOUR_RE,
  LAYER_HEIGHTS_UM,
  colourShortName,
  formatPaise,
  groupColours,
  layerHeightLabel,
  newCustomColourId,
  swatchBackground,
  type CustomColour,
  type LayerHeightUm,
  type MaterialId,
  type PublicColour,
  type PublicMaterial,
} from "@print/shared";
import { api, button, h, iconButton, iconEl, messageOf, note, reloadPage, renderer, row, setDirty, textInput, type Child, type Editor } from "./kit";

export type EditorCatalog = { materials: PublicMaterial[]; layerHeights: LayerHeightUm[] };

/** A material's colours as the editor shows them: its supplier palette (fixed)
 *  then its custom colours from the edit state, so one added or renamed here
 *  shows before it is saved. */
function editorColours(m: PublicMaterial, customs: readonly CustomColour[]): PublicColour[] {
  const palette = m.colours.filter((c) => !c.custom);
  return [
    ...palette,
    ...customs
      .filter((c) => c.material === m.id)
      .map(
        (c): PublicColour => ({
          id: c.id,
          name: c.name,
          hex: c.hex,
          ...(palette.length > 0 ? { group: CUSTOM_COLOUR_GROUP } : {}),
          custom: true,
          enabled: false,
        }),
      ),
  ];
}

interface Draft {
  id?: string;
  name: string;
  hex: string;
  /** The hex field exactly as typed ("d00000" and "#d00000" both work). */
  hexText: string;
}
const emptyDraft = (): Draft => ({ name: "", hex: "#1F1F1F", hexText: "#1F1F1F" });
const hexFromText = (text: string) => (text.startsWith("#") ? text : `#${text}`).toUpperCase();

export function mountCatalog(ed: Editor, catalog: EditorCatalog, sellPerGramPaise: Record<string, number>): void {
  const materials: Record<string, boolean> = {};
  const colours: Record<string, Record<string, boolean>> = {};
  const customColours: CustomColour[] = [];
  for (const m of catalog.materials) {
    materials[m.id] = m.enabled;
    colours[m.id] = {};
    for (const c of m.colours) {
      colours[m.id]![c.id] = c.enabled;
      if (c.custom) customColours.push({ id: c.id, name: c.name, hex: c.hex, material: m.id });
    }
  }
  const s = {
    materials,
    colours,
    customColours,
    layerHeights: [...catalog.layerHeights],
    expanded: Object.fromEntries(catalog.materials.map((m) => [m.id, m.enabled])) as Record<string, boolean>,
    drafts: {} as Record<string, Draft>,
    filter: "",
    dirty: false,
    saving: false,
  };
  const touch = () => {
    s.dirty = true;
    setDirty(ed.name, true);
    render();
  };
  const setColours = (material: string, ids: string[], on: boolean) => {
    for (const id of ids) s.colours[material]![id] = on;
    touch();
  };

  const save = async () => {
    s.saving = true;
    render();
    const enabled: Record<string, string[]> = {};
    for (const m of catalog.materials) {
      enabled[m.id] = editorColours(m, s.customColours)
        .filter((c) => s.colours[m.id]?.[c.id])
        .map((c) => c.id);
    }
    const result = await api("/api/admin/catalog", {
      method: "PUT",
      json: { materials: s.materials, colours: enabled, customColours: s.customColours, layerHeights: s.layerHeights },
    });
    s.saving = false;
    if (!result.ok) alert(messageOf(result, "Saving catalog changes failed."));
    else {
      s.dirty = false;
      setDirty(ed.name, false);
      reloadPage();
    }
    render();
  };

  const draftOf = (id: string) => (s.drafts[id] ??= emptyDraft());

  /** Add, rename/recolour and delete the admin's own colours of one material. */
  const customColoursBox = (m: PublicMaterial): HTMLElement => {
    const customs = s.customColours.filter((c) => c.material === m.id);
    const d = draftOf(m.id);
    const name = d.name.trim();
    const duplicate = customs.some((c) => c.id !== d.id && c.name.toLowerCase() === name.toLowerCase());
    const hexValid = HEX_COLOUR_RE.test(hexFromText(d.hexText));
    // Never add a colour while the field shows something other than what would be saved.
    const valid = name.length > 0 && hexValid && !duplicate;
    const reset = () => {
      s.drafts[m.id] = emptyDraft();
    };
    const submit = () => {
      if (!valid) return;
      const existing = d.id ? s.customColours.find((c) => c.id === d.id) : undefined;
      if (existing) {
        existing.name = name;
        existing.hex = d.hex;
      } else {
        const taken = [...catalog.materials.flatMap((x) => x.colours.map((c) => c.id)), ...s.customColours.map((c) => c.id)];
        const id = newCustomColourId(m.id as MaterialId, name, taken);
        s.customColours.push({ id, name, hex: d.hex, material: m.id as MaterialId });
        // A colour is added because it is in stock: offer it straight away.
        s.colours[m.id]![id] = true;
      }
      reset();
      touch();
    };
    const setHex = (text: string) => {
      d.hexText = text;
      const hex = hexFromText(text);
      if (HEX_COLOUR_RE.test(hex)) d.hex = hex;
      render();
    };
    const enter = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    };
    return h(
      "div",
      { class: "sub-box dashed" },
      h("p", { class: "tile-label muted" }, d.id ? "Edit colour" : `Add a ${m.name} colour`),
      customs.length > 0
        ? h(
            "ul",
            { class: "custom-colours mt-2" },
            customs.map((c) =>
              h(
                "li",
                { class: "custom-colour" },
                h("span", { class: "swatch", style: `background:${c.hex}` }),
                c.name,
                h("span", { class: "mono faint" }, c.hex),
                iconButton(
                  "pencil",
                  `Edit ${c.name}`,
                  () => {
                    s.drafts[m.id] = { id: c.id, name: c.name, hex: c.hex, hexText: c.hex };
                    render();
                  },
                  { small: true },
                ),
                iconButton(
                  "trash",
                  `Delete ${c.name}`,
                  () => {
                    if (!confirm(`Delete ${c.name}? Existing quotations keep its name.`)) return;
                    if (d.id === c.id) reset();
                    s.customColours = s.customColours.filter((x) => x.id !== c.id);
                    delete s.colours[m.id]![c.id];
                    touch();
                  },
                  { small: true },
                ),
              ),
            ),
          )
        : null,
      h(
        "div",
        { class: "inline-row mt-2" },
        textInput({
          value: d.name,
          class: "colour-name",
          attrs: { maxlength: CUSTOM_COLOUR_NAME_MAX, placeholder: "Colour name, e.g. Signal Orange", "aria-label": "Colour name", "data-k": `cn-${m.id}`, onkeydown: enter },
          onInput: (v) => {
            d.name = v;
            render();
          },
        }),
        h("input", {
          type: "color",
          class: "colour-picker",
          value: d.hex.toLowerCase(),
          "aria-label": "Pick colour",
          "data-k": `cp-${m.id}`,
          // "change", not "input": a re-render mid-drag would close the picker.
          onchange: (e: Event) => setHex((e.target as HTMLInputElement).value.toUpperCase()),
        }),
        textInput({
          value: d.hexText,
          invalid: !hexValid,
          class: "hex-input mono",
          attrs: { maxlength: 7, "aria-label": "Hex code", spellcheck: "false", "data-k": `hx-${m.id}`, onkeydown: enter },
          onInput: (v) => setHex(v.trim()),
        }),
        button(d.id ? "Update" : "Add", submit, { ghost: true, disabled: !valid }),
        d.id
          ? iconButton("x", "Cancel editing", () => {
              reset();
              render();
            })
          : null,
      ),
      duplicate ? h("p", { class: "hint hint-faint mt-1h" }, `${m.name} already has a colour with that name.`) : null,
    );
  };

  const materialBlock = (m: PublicMaterial, needle: string): HTMLElement | null => {
    // The shop's own materials appear here once named (Your own materials).
    if (m.setup && !m.setup.named) return null;
    const all = editorColours(m, s.customColours);
    const enabledCount = all.filter((c) => s.colours[m.id]?.[c.id]).length;
    const on = s.materials[m.id]!;
    const shown = needle ? all.filter((c) => c.name.toLowerCase().includes(needle)) : all;
    if (needle && shown.length === 0) return null;
    const open = needle ? true : !!s.expanded[m.id];
    const shownIds = shown.map((c) => c.id);
    return h(
      "div",
      null,
      h(
        "div",
        { class: "material-head" },
        h(
          "div",
          { class: "inline-row nowrap" },
          h(
            "button",
            {
              type: "button",
              class: "fold-btn",
              "aria-expanded": open,
              "aria-label": `${open ? "Collapse" : "Expand"} ${m.name}`,
              disabled: !!needle,
              onclick: () => {
                s.expanded[m.id] = !s.expanded[m.id];
                render();
              },
            },
            iconEl("chevronDown", `icon-sm fold${open ? "" : " folded"}`),
          ),
          h(
            "label",
            { class: "check strong-650" },
            h("input", {
              type: "checkbox",
              checked: on,
              // One of the shop's own materials can't go on sale before it has a profile.
              disabled: !!m.setup?.problem && !on,
              "aria-label": m.name,
              onchange: (e: Event) => {
                s.materials[m.id] = (e.target as HTMLInputElement).checked;
                touch();
              },
            }),
            m.name,
            h("span", { class: "material-meta" }, `${formatPaise(sellPerGramPaise[m.id] ?? 0)}/g · ${enabledCount}/${all.length} colours`),
          ),
        ),
        h(
          "div",
          { class: "inline-row nowrap text-xs" },
          button(needle ? `All ${shown.length}` : "All", () => setColours(m.id, shownIds, true), { ghost: true, cls: "btn-xs", attrs: { "aria-label": `Enable all ${m.name} colours` } }),
          button("None", () => setColours(m.id, shownIds, false), { ghost: true, cls: "btn-xs", attrs: { "aria-label": `Disable all ${m.name} colours` } }),
        ),
      ),
      m.setup?.problem
        ? h("p", { class: "hint hint-faint indent mt-1" }, `${on ? "Not on sale yet: " : ""}${m.setup.problem} See Your own materials below.`)
        : m.setup?.ready && !on
          ? h("p", { class: "hint hint-faint indent mt-1" }, "Ready to sell: tick it to put it on sale, then save.")
          : null,
      on && enabledCount === 0
        ? // Customers could pick the material but no colour, and checkout would refuse it.
          h("p", { class: "hint hint-danger indent mt-1", role: "status" }, "No colours switched on: customers can't order it until you add or tick at least one.")
        : null,
      open
        ? h(
            "div",
            { class: "stack-3 mt-3" },
            h(
              "div",
              { class: `stack-3${on ? "" : " inert-off"}` },
              // Multi-line tiers split into their filament lines, each with its
              // own All/None; custom colours form their own section.
              groupColours(shown).map(({ group, colours: cs }) => {
                const ids = cs.map((c) => c.id);
                const groupOn = cs.filter((c) => s.colours[m.id]?.[c.id]).length;
                return h(
                  "div",
                  null,
                  group
                    ? h(
                        "div",
                        { class: "group-head" },
                        h("span", { class: "tile-label muted" }, group, h("span", { class: "group-count" }, `${groupOn}/${cs.length}`)),
                        h(
                          "span",
                          { class: "inline-row nowrap text-xs" },
                          h("button", { type: "button", class: "link-btn", "aria-label": `Enable all ${group}`, onclick: () => setColours(m.id, ids, true) }, "All"),
                          h("button", { type: "button", class: "link-btn", "aria-label": `Disable all ${group}`, onclick: () => setColours(m.id, ids, false) }, "None"),
                        ),
                      )
                    : null,
                  h(
                    "div",
                    { class: "pills" },
                    cs.map((c) => {
                      const pressed = s.colours[m.id]?.[c.id] ?? false;
                      return h(
                        "button",
                        {
                          type: "button",
                          class: "colour-pill",
                          "aria-pressed": pressed,
                          title: c.custom ? `${c.name} (${c.hex})` : c.name,
                          "data-k": `p-${m.id}-${c.id}`,
                          onclick: () => {
                            s.colours[m.id]![c.id] = !pressed;
                            touch();
                          },
                        },
                        h("span", { class: "swatch", style: `background:${swatchBackground(c)}` }),
                        c.custom ? c.name : colourShortName(c),
                      );
                    }),
                  ),
                );
              }),
              all.length === 0 ? note("No colours yet — add the ones you have in stock below.") : null,
            ),
            // Usable while the material is off, so colours can be set up first.
            customColoursBox(m),
          )
        : null,
    );
  };

  const view = (): Child[] => {
    const needle = s.filter.trim().toLowerCase();
    return [
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend" }, "Layer heights offered"),
        note("Untick any your printer doesn't print at. With only one left, customers just see it, with nothing to choose."),
        h(
          "div",
          { class: "check-row mt-2" },
          LAYER_HEIGHTS_UM.map((um) => {
            const on = s.layerHeights.includes(um);
            const last = on && s.layerHeights.length === 1;
            return h(
              "label",
              { class: "check", title: last ? "At least one layer height stays on" : null },
              h("input", {
                type: "checkbox",
                checked: on,
                disabled: last,
                onchange: (e: Event) => {
                  const checked = (e.target as HTMLInputElement).checked;
                  s.layerHeights = LAYER_HEIGHTS_UM.filter((x) => (x === um ? checked : s.layerHeights.includes(x)));
                  touch();
                },
              }),
              layerHeightLabel(um),
            );
          }),
        ),
      ),
      h(
        "label",
        { class: "search-field" },
        h("span", { class: "sr-only" }, "Filter colours"),
        iconEl("search", "icon-sm"),
        h("input", {
          type: "search",
          class: "input-base input-sm",
          value: s.filter,
          placeholder: "Filter colours — e.g. silk, glow, translucent",
          oninput: (e: Event) => {
            s.filter = (e.target as HTMLInputElement).value;
            render();
          },
        }),
      ),
      catalog.materials.map((m) => materialBlock(m, needle)),
      row(button("Save changes", save, { disabled: !s.dirty, busy: s.saving, busyText: "Saving…" }), s.dirty && !s.saving ? h("span", { class: "hint hint-faint" }, "Unsaved changes") : null),
    ];
  };
  const render = renderer(ed.body, view);
}
