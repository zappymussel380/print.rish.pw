/** Admin → Site: the shop's profile and the FAQ. */
import {
  ACCENTS,
  ACCENT_IDS,
  DEFAULT_SITE_PROFILE,
  FAQ_LIMITS,
  MATERIAL_IDS,
  SITE_PROFILE_LIMITS,
  accentCss,
  hasCustomGuide,
  isCustomMaterial,
  materialName,
  siteProfileFieldSchemas,
  type AccentId,
  type CustomMaterialNames,
  type FaqEntry,
  type FaqSettings,
  type MaterialId,
  type SiteProfile,
} from "@print/shared";
import {
  api,
  button,
  checkbox,
  field,
  h,
  hint,
  iconButton,
  messageOf,
  note,
  reloadPage,
  renderer,
  row,
  setDirty,
  textInput,
  type Child,
  type Editor,
} from "./kit";

type TextKey = "brandName" | "tagline" | "city" | "quotationPrefix" | "whatsappNumber" | "email" | "phone" | "address" | "footerNote";

const FIELDS: { key: TextKey; label: string; hint?: string; max: number; multiline?: boolean }[] = [
  { key: "brandName", label: "Shop name", hint: "Header, page titles, PDFs and messages.", max: SITE_PROFILE_LIMITS.brandName },
  { key: "tagline", label: "Tagline", hint: "Shown after the name in browser tabs.", max: SITE_PROFILE_LIMITS.tagline },
  { key: "city", label: "City", hint: "“3D printing · City”, pickup and shipping copy.", max: SITE_PROFILE_LIMITS.city },
  { key: "quotationPrefix", label: "Quotation initials", hint: "2–5 capital letters: AP-2026-0001. Earlier numbers keep working.", max: 5 },
  { key: "whatsappNumber", label: "WhatsApp number", hint: "With country code, e.g. 919876543210. Quotes hand off here.", max: 20 },
  { key: "email", label: "Contact email", max: SITE_PROFILE_LIMITS.email },
  { key: "phone", label: "Phone", max: SITE_PROFILE_LIMITS.phone },
  { key: "address", label: "Address", hint: "Shown on the contact page.", max: SITE_PROFILE_LIMITS.address, multiline: true },
  { key: "footerNote", label: "Footer note", hint: "A bare domain in it becomes a link.", max: SITE_PROFILE_LIMITS.footerNote },
];

/** The shop's identity: name, contact details, accent colour, and which
 *  materials /materials explains. Empty WhatsApp/email fall back to the
 *  server's environment settings. */
export function mountSite(ed: Editor, profile: SiteProfile | null, materialNames: CustomMaterialNames): void {
  const start = profile ?? DEFAULT_SITE_PROFILE;
  const s = {
    form: {
      brandName: start.brandName,
      tagline: start.tagline,
      city: start.city,
      quotationPrefix: start.quotationPrefix,
      whatsappNumber: start.contact.whatsappNumber,
      email: start.contact.email,
      phone: start.contact.phone,
      address: start.contact.address,
      footerNote: start.footerNote,
    } as Record<TextKey, string>,
    // One of the shop's own materials that has lost its name or copy isn't on
    // the page any more; the next save drops it.
    materials: start.materialsPage.filter((m) => !isCustomMaterial(m) || hasCustomGuide(materialNames, m)),
    accent: start.accent as AccentId,
    dirty: false,
    saving: false,
    error: null as string | null,
  };
  const touch = () => {
    s.dirty = true;
    setDirty(ed.name, true);
    render();
  };

  // Preview the accent across this page as it's picked; it outranks the
  // layout's own accent style, which comes earlier.
  const preview = h("style", { id: "site-accent-preview" });
  document.body.append(preview);
  const showAccent = () => {
    preview.textContent = s.accent === start.accent ? "" : accentCss(s.accent, true);
  };

  const save = async () => {
    s.saving = true;
    s.error = null;
    render();
    const f = s.form;
    const result = await api("/api/admin/site", {
      method: "PUT",
      json: {
        brandName: f.brandName,
        tagline: f.tagline,
        city: f.city,
        contact: { whatsappNumber: f.whatsappNumber, email: f.email, phone: f.phone, address: f.address },
        footerNote: f.footerNote,
        quotationPrefix: f.quotationPrefix.trim().toUpperCase(),
        materialsPage: s.materials,
        accent: s.accent,
      },
    });
    s.saving = false;
    if (!result.ok) s.error = messageOf(result, "Saving the site profile failed.");
    else {
      s.dirty = false;
      setDirty(ed.name, false);
      // The header, title and accent come from the profile.
      reloadPage();
    }
    render();
  };

  const view = (): Child[] => {
    const invalid = new Set<string>(FIELDS.filter((f) => !siteProfileFieldSchemas[f.key].safeParse(s.form[f.key]).success).map((f) => f.key));
    if (s.materials.length === 0) invalid.add("materialsPage");
    return [
      profile === null ? h("p", { class: "hint hint-danger" }, "Could not load the saved profile; showing defaults.") : null,
      h(
        "div",
        { class: "form-grid cols-2" },
        FIELDS.map((f) =>
          field(
            f.label,
            textInput({
              value: s.form[f.key],
              invalid: invalid.has(f.key),
              multiline: f.multiline ? 2 : undefined,
              attrs: { maxlength: f.max },
              onInput: (v) => {
                s.form[f.key] = v;
                touch();
              },
            }),
            f.hint,
            f.multiline ? "span-2" : "",
          ),
        ),
      ),
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend-sm" }, "Accent colour"),
        note(
          "Buttons, links, prices and the name in the header, across the whole site and the quotation PDF. Each has a light- and a dark-theme shade; errors stay red.",
        ),
        h(
          "div",
          { class: "accent-options mt-2" },
          ACCENT_IDS.map((id) => {
            const { label, light, dark } = ACCENTS[id];
            return h(
              "label",
              { class: "accent-option", "data-on": s.accent === id },
              h("input", {
                type: "radio",
                name: "accent",
                value: id,
                class: "sr-only",
                checked: s.accent === id,
                onchange: () => {
                  s.accent = id;
                  showAccent();
                  touch();
                },
              }),
              h("span", { class: "accent-dot", "aria-hidden": "true", style: `background: linear-gradient(135deg, ${light} 50%, ${dark} 50%)` }),
              label,
            );
          }),
        ),
      ),
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend-sm" }, "Materials page"),
        note("Which materials /materials compares, side by side. Independent of what is on sale."),
        h(
          "div",
          { class: "check-row mt-2" },
          MATERIAL_IDS.filter((m) => !isCustomMaterial(m) || materialNames[m]?.name).map((m) => {
            // One of the shop's own materials needs copy before the page can explain it.
            const noCopy = isCustomMaterial(m) && !hasCustomGuide(materialNames, m);
            return checkbox(
              [materialName(m, materialNames), noCopy ? h("span", { class: "hint hint-faint" }, "(write its text under Filament → Your own materials)") : null],
              s.materials.includes(m),
              (on) => {
                // Keep catalog order so the comparison reads the same way everywhere.
                s.materials = MATERIAL_IDS.filter((id) => (id === m ? on : s.materials.includes(id as MaterialId)));
                touch();
              },
              { disabled: noCopy },
            );
          }),
        ),
      ),
      row(
        button("Save site profile", save, { disabled: !s.dirty || invalid.size > 0, busy: s.saving, busyText: "Saving…" }),
        invalid.has("materialsPage")
          ? hint("Pick at least one material for the materials page.", "danger")
          : invalid.size > 0
            ? hint("Check the highlighted fields.", "danger")
            : s.dirty && !s.saving
              ? hint("Unsaved changes")
              : null,
        s.error ? hint(s.error, "danger", "alert") : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}

const newId = () => `custom-${Math.random().toString(36).slice(2, 10)}`;

/** The FAQ is written from the shop's settings; here the owner hides
 *  generated answers that don't fit and adds their own. */
export function mountFaq(ed: Editor, generated: FaqEntry[], settings: FaqSettings): void {
  const s = {
    hidden: new Set(settings.hidden),
    custom: settings.custom.map((e) => ({ ...e })),
    dirty: false,
    saving: false,
    error: null as string | null,
  };
  const touch = () => {
    s.dirty = true;
    setDirty(ed.name, true);
    render();
  };
  const move = (i: number, by: number) => {
    const [item] = s.custom.splice(i, 1);
    s.custom.splice(i + by, 0, item!);
    touch();
  };

  const save = async () => {
    s.saving = true;
    s.error = null;
    render();
    const result = await api("/api/admin/faq", {
      method: "PUT",
      json: { custom: s.custom.map((e) => ({ id: e.id, q: e.q.trim(), a: e.a.trim() })), hidden: [...s.hidden] },
    });
    s.saving = false;
    if (!result.ok) s.error = messageOf(result, "Saving the FAQ failed.");
    else {
      s.dirty = false;
      setDirty(ed.name, false);
    }
    render();
  };

  const view = (): Child[] => {
    const incomplete = s.custom.some((e) => !e.q.trim() || !e.a.trim());
    return [
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend" }, "Answered from your settings"),
        note("These follow your materials, colours, printer, lead time and contact details automatically. Untick any that don't fit your shop."),
        h(
          "ul",
          { class: "faq-checks mt-3" },
          generated.map((e) =>
            h(
              "li",
              null,
              h(
                "label",
                { class: "check check-top" },
                h("input", {
                  type: "checkbox",
                  checked: !s.hidden.has(e.id),
                  "aria-label": e.q,
                  onchange: (ev: Event) => {
                    if ((ev.target as HTMLInputElement).checked) s.hidden.delete(e.id);
                    else s.hidden.add(e.id);
                    touch();
                  },
                }),
                h(
                  "span",
                  { class: "min-w-0" },
                  h("span", { class: s.hidden.has(e.id) ? "faint struck" : "strong-600" }, e.q),
                  h("span", { class: "faq-check-answer" }, e.a),
                ),
              ),
            ),
          ),
        ),
      ),
      h(
        "fieldset",
        { class: "fieldset" },
        h("legend", { class: "legend" }, "Your own questions"),
        note("Shown after the ones above — good for your policies: custom colours, design help, payment methods, pickup hours."),
        h(
          "div",
          { class: "stack-3 mt-3" },
          s.custom.map((e, i) =>
            h(
              "div",
              { class: "sub-box" },
              h(
                "div",
                { class: "inline-row nowrap" },
                textInput({
                  value: e.q,
                  class: "flex-1 strong-600",
                  attrs: { maxlength: FAQ_LIMITS.question, placeholder: "Question", "aria-label": `Question ${i + 1}`, "data-k": `q-${e.id}` },
                  onInput: (v) => {
                    e.q = v;
                    touch();
                  },
                }),
                iconButton("arrowUp", "Move up", () => move(i, -1), { disabled: i === 0 }),
                iconButton("arrowDown", "Move down", () => move(i, 1), { disabled: i === s.custom.length - 1 }),
                iconButton("trash", `Delete question ${i + 1}`, () => {
                  s.custom.splice(i, 1);
                  touch();
                }),
              ),
              textInput({
                value: e.a,
                multiline: 3,
                class: "mt-2",
                attrs: { maxlength: FAQ_LIMITS.answer, placeholder: "Answer", "aria-label": `Answer ${i + 1}`, "data-k": `a-${e.id}` },
                onInput: (v) => {
                  e.a = v;
                  touch();
                },
              }),
            ),
          ),
        ),
        button(
          "Add a question",
          () => {
            s.custom.push({ id: newId(), q: "", a: "" });
            touch();
          },
          { ghost: true, icon: "plus", disabled: s.custom.length >= FAQ_LIMITS.entries, cls: "mt-3" },
        ),
      ),
      row(
        button("Save FAQ", save, { disabled: !s.dirty || incomplete, busy: s.saving, busyText: "Saving…" }),
        incomplete ? hint("Every question needs an answer.", "danger") : s.dirty && !s.saving ? hint("Unsaved changes") : null,
        s.error ? hint(s.error, "danger", "alert") : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}
