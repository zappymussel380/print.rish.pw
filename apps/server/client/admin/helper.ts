/**
 * Admin → Filament → Material helper: "Help me choose" on the quote page —
 * which needs customers can tick (four built in, each switchable, plus up to
 * four of the shop's own) and how each material on sale rates on every one.
 */
import {
  BUILT_IN_NEED_COPY,
  BUILT_IN_NEEDS,
  NEED_SCORE_LABELS,
  OWN_NEED_LIMITS,
  OWN_NEEDS,
  type MaterialHelperSettings,
  type MaterialId,
  type NeedId,
  type NeedScore,
  type OwnNeed,
  type PublicMaterial,
} from "@print/shared";
import { api, button, checkbox, h, hint, iconButton, messageOf, note, renderer, row, setDirty, textInput, type Child, type Editor } from "./kit";

export function mountHelper(ed: Editor, initial: MaterialHelperSettings, catalog: { materials: PublicMaterial[] }): void {
  const s = {
    state: structuredClone(initial),
    dirty: false,
    saving: false,
    error: null as string | null,
  };
  const mutate = (fn: (d: MaterialHelperSettings) => void) => {
    fn(s.state);
    s.dirty = true;
    s.error = null;
    setDirty(ed.name, true);
    render();
  };

  const save = async () => {
    s.saving = true;
    s.error = null;
    render();
    const result = await api<MaterialHelperSettings>("/api/admin/material-helper", { method: "PUT", json: s.state });
    s.saving = false;
    if (!result.ok || !result.data) s.error = messageOf(result, "Saving the material helper failed.");
    else {
      const { error: _error, ...saved } = result.data;
      s.state = saved as MaterialHelperSettings;
      s.dirty = false;
      setDirty(ed.name, false);
    }
    render();
  };

  const view = (): Child[] => {
    const st = s.state;
    const onSale = catalog.materials.filter((m) => m.enabled);
    const ownIds = OWN_NEEDS.filter((id) => st.own[id]);
    const freeSlot = OWN_NEEDS.find((id) => !st.own[id]);
    const columns: { id: NeedId; label: string }[] = [
      ...BUILT_IN_NEEDS.filter((id) => st.builtIn[id]).map((id) => ({ id, label: BUILT_IN_NEED_COPY[id].label })),
      ...ownIds.filter((id) => st.own[id]!.enabled).map((id) => ({ id, label: st.own[id]!.label || "Unnamed" })),
    ];
    const blankLabel = ownIds.some((id) => !st.own[id]!.label.trim());
    ed.status(st.enabled ? `${columns.length} need${columns.length === 1 ? "" : "s"}` : "off");

    const removeNeed = (id: OwnNeed) =>
      mutate((d) => {
        delete d.own[id];
        // A need added later in this slot starts unrated, not with these scores.
        for (const scores of Object.values(d.scores)) if (scores) delete scores[id];
      });

    return [
      note(
        "On the quote page, customers who aren't sure which material to pick can tick what matters for their part. The material on sale that rates best on those needs is picked for them (the cheaper one on a tie), with a line saying why. They can still change it.",
      ),
      checkbox("Show “Help me choose” to customers", st.enabled, (on) => mutate((d) => void (d.enabled = on))),
      h(
        "div",
        null,
        h("p", { class: "text-sm strong-600" }, "Needs"),
        h(
          "div",
          { class: "form-grid cols-2 mt-2 gap-2" },
          BUILT_IN_NEEDS.map((id) =>
            h(
              "label",
              { class: "need-box" },
              h("input", { type: "checkbox", checked: st.builtIn[id], onchange: (e: Event) => mutate((d) => void (d.builtIn[id] = (e.target as HTMLInputElement).checked)) }),
              h("span", null, h("span", { class: "block strong-600" }, BUILT_IN_NEED_COPY[id].label), h("span", { class: "block text-xs muted" }, BUILT_IN_NEED_COPY[id].description)),
            ),
          ),
        ),
      ),
      h(
        "div",
        null,
        h("p", { class: "text-sm strong-600" }, "Your own needs"),
        h("p", { class: "hint hint-faint mt-1" }, "Up to four more, such as “Food contact” or “Flexible”. Rate each material on them below."),
        h(
          "div",
          { class: "stack-2 mt-2" },
          ownIds.map((id) => {
            const need = st.own[id]!;
            return h(
              "div",
              { class: "own-need" },
              h(
                "label",
                { class: "check text-xs muted" },
                h("input", { type: "checkbox", checked: need.enabled, onchange: (e: Event) => mutate((d) => void (d.own[id]!.enabled = (e.target as HTMLInputElement).checked)) }),
                "On",
              ),
              textInput({
                value: need.label,
                invalid: !need.label.trim(),
                attrs: { maxlength: OWN_NEED_LIMITS.label, placeholder: "Name, e.g. Flexible", "aria-label": "Need name", "data-k": `nl-${id}` },
                onInput: (v) => mutate((d) => void (d.own[id]!.label = v)),
              }),
              textInput({
                value: need.description,
                attrs: { maxlength: OWN_NEED_LIMITS.description, placeholder: "What it means for the part (optional)", "aria-label": "Need description", "data-k": `nd-${id}` },
                onInput: (v) => mutate((d) => void (d.own[id]!.description = v)),
              }),
              iconButton("trash", `Remove ${need.label || "this need"}`, () => removeNeed(id), { danger: true }),
            );
          }),
        ),
        freeSlot
          ? button(
              "Add a need",
              () =>
                mutate((d) => {
                  d.own[freeSlot] = { label: "", description: "", enabled: true };
                }),
              { ghost: true, icon: "plus", cls: "mt-2" },
            )
          : null,
      ),
      h(
        "div",
        null,
        h("p", { class: "text-sm strong-600" }, "How each material rates"),
        h("p", { class: "hint hint-faint mt-1" }, "Materials appear here once they're on sale (Catalog, above). “—” means it's never picked for that need."),
        onSale.length === 0 || columns.length === 0
          ? h("p", { class: "text-sm muted mt-2" }, "Switch on a material and a need to rate them.")
          : h(
              "div",
              { class: "table-scroll mt-2", "data-scroll": true },
              h(
                "table",
                { class: "admin-table compact" },
                h("thead", null, h("tr", null, h("th", null, "Material"), columns.map((c) => h("th", null, c.label)))),
                h(
                  "tbody",
                  null,
                  onSale.map((m) =>
                    h(
                      "tr",
                      null,
                      h("td", { class: "strong-600" }, m.name),
                      columns.map((c) =>
                        h(
                          "td",
                          null,
                          h(
                            "select",
                            {
                              class: "input-base input-xs input-auto",
                              "aria-label": `${m.name}: ${c.label}`,
                              onchange: (e: Event) =>
                                mutate((d) => {
                                  const scores = (d.scores[m.id as MaterialId] ??= {});
                                  scores[c.id] = Number((e.target as HTMLSelectElement).value) as NeedScore;
                                }),
                            },
                            ([0, 1, 2, 3] as const).map((score) =>
                              h("option", { value: score, selected: (st.scores[m.id as MaterialId]?.[c.id] ?? 0) === score }, NEED_SCORE_LABELS[score]),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
      ),
      row(
        button("Save material helper", save, { disabled: !s.dirty || blankLabel, busy: s.saving, busyText: "Saving…" }),
        s.error
          ? hint(s.error, "danger", "alert")
          : blankLabel
            ? hint("Name each of your own needs, or remove it.", "danger")
            : s.dirty
              ? hint("Unsaved changes")
              : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}
