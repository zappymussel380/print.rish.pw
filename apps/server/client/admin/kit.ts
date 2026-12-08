/**
 * What every admin editor shares: talking to the API, mounting into the folded
 * tile the server rendered, re-rendering from state without losing the caret,
 * and the small form pieces the editors are built from.
 */
import { append, h, iconEl, pageData, type Attrs, type Child } from "../quote/dom";
import type { IconName } from "../../pages/icons";

export { h, iconEl, pageData, type Child };

export interface ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  /** The parsed JSON body, if there was one. */
  data: (T & { error?: { message?: string } }) | null;
}

/** Call the admin API the way its CSRF guard expects (X-Requested-With). A
 *  plain object body is sent as JSON; a Blob or string as it is. */
export async function api<T = Record<string, unknown>>(
  url: string,
  init: { method?: string; json?: unknown; body?: BodyInit; type?: string } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { "X-Requested-With": "XMLHttpRequest" };
  let body = init.body;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.type) {
    headers["Content-Type"] = init.type;
  }
  try {
    const res = await fetch(url, { method: init.method ?? "GET", headers, body, cache: "no-store" });
    const data = (await res.json().catch(() => null)) as ApiResult<T>["data"];
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: { message: "Couldn't reach the server. Check the connection." } } as ApiResult<T>["data"] };
  }
}

export const messageOf = (result: ApiResult<unknown>, fallback: string): string => result.data?.error?.message ?? fallback;

// ------------------------------------------------------------------ editors

export interface Editor {
  name: string;
  details: HTMLDetailsElement;
  body: HTMLElement;
  /** The text at the right of the folded summary. */
  status: (text: string) => void;
}

export function findEditor(name: string): Editor | null {
  const details = document.querySelector<HTMLDetailsElement>(`details[data-editor="${name}"]`);
  if (!details) return null;
  const body = details.querySelector<HTMLElement>("[data-editor-body]")!;
  const statusEl = details.querySelector<HTMLElement>("[data-editor-status]")!;
  return {
    name,
    details,
    body,
    status: (text) => {
      if (statusEl.textContent !== text) statusEl.textContent = text;
    },
  };
}

/** Run each editor's mount on its tile, if the page has it. */
export function mountAll(data: Record<string, (editor: Editor) => void>): void {
  for (const [name, mount] of Object.entries(data)) {
    const editor = findEditor(name);
    if (editor) mount(editor);
  }
  restoreView();
}

// ---------------------------------------------------- state → DOM rendering

/** A control's identity across re-renders: its data-k, else what it is and
 *  what it's labelled, numbered among controls that look the same. */
function signature(el: Element): string {
  const k = el.getAttribute("data-k");
  if (k) return `k:${k}`;
  const label = el.getAttribute("name") ?? el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.textContent?.trim() ?? "";
  return `${el.tagName}|${el.getAttribute("type") ?? ""}|${label}`;
}

function locate(root: Element, target: Element): { sig: string; n: number } | null {
  if (!root.contains(target) || target === root) return null;
  const sig = signature(target);
  let n = 0;
  for (const el of root.querySelectorAll("input, select, textarea, button, a, summary, [tabindex]")) {
    if (el === target) return { sig, n };
    if (signature(el) === sig) n += 1;
  }
  return null;
}

function find(root: Element, { sig, n }: { sig: string; n: number }): HTMLElement | null {
  let i = 0;
  for (const el of root.querySelectorAll<HTMLElement>("input, select, textarea, button, a, summary, [tabindex]")) {
    if (signature(el) === sig && i++ === n) return el;
  }
  return null;
}

/** Rebuild `root` from `view()` whenever the returned function is called
 *  (at most once per task), keeping focus, caret and [data-scroll] offsets:
 *  editors keep their state in plain objects and re-render it whole. */
export function renderer(root: HTMLElement, view: () => Child[]): () => void {
  let queued = false;
  const render = () => {
    queued = false;
    const active = document.activeElement;
    const focus = active ? locate(root, active) : null;
    const input = active as HTMLInputElement | null;
    let selection: [number, number] | null = null;
    try {
      if (focus && input && typeof input.selectionStart === "number") selection = [input.selectionStart, input.selectionEnd ?? input.selectionStart];
    } catch {
      selection = null; // inputs without a caret (number, email) throw here
    }
    const scrolls = [...root.querySelectorAll<HTMLElement>("[data-scroll]")].map((el) => [el.scrollTop, el.scrollLeft] as const);

    root.replaceChildren();
    append(root, view());

    root.querySelectorAll<HTMLElement>("[data-scroll]").forEach((el, i) => {
      const s = scrolls[i];
      if (s) [el.scrollTop, el.scrollLeft] = s;
    });
    if (focus) {
      const el = find(root, focus);
      if (el) {
        el.focus({ preventScroll: true });
        if (selection) {
          try {
            (el as HTMLInputElement).setSelectionRange(...selection);
          } catch {
            // not a text control
          }
        }
      }
    }
  };
  render();
  return () => {
    if (queued) return;
    queued = true;
    queueMicrotask(render);
  };
}

// ------------------------------------------------ unsaved work and reloads

const dirtyEditors = new Set<string>();

export function setDirty(name: string, dirty: boolean): void {
  if (dirty) dirtyEditors.add(name);
  else dirtyEditors.delete(name);
}

const VIEW_KEY = "print-admin-view";

/** Reload so every editor shows what was just saved (other editors read the
 *  same settings), keeping which tiles are open and the scroll position. Not
 *  while another editor has unsaved changes: they would be lost. */
export function reloadPage(): void {
  if (dirtyEditors.size > 0) return;
  try {
    const open = [...document.querySelectorAll<HTMLDetailsElement>("details[data-editor]")].filter((d) => d.open).map((d) => d.dataset.editor);
    sessionStorage.setItem(VIEW_KEY, JSON.stringify({ path: location.pathname, open, y: scrollY }));
  } catch {
    // storage blocked: reload anyway
  }
  location.reload();
}

export function restoreView(): void {
  let saved: { path?: string; open?: string[]; y?: number } | null = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "null");
    sessionStorage.removeItem(VIEW_KEY);
  } catch {
    saved = null;
  }
  if (!saved || saved.path !== location.pathname) return;
  for (const name of saved.open ?? []) {
    const details = document.querySelector<HTMLDetailsElement>(`details[data-editor="${name}"]`);
    if (details) details.open = true;
  }
  if (typeof saved.y === "number") scrollTo(0, saved.y);
}

// -------------------------------------------------------------- the shell

const signOut = document.querySelector<HTMLButtonElement>("[data-sign-out]");
signOut?.addEventListener("click", async () => {
  signOut.disabled = true;
  await api("/api/admin/logout", { method: "POST" });
  location.assign("/admin/login");
});

// ------------------------------------------------------------ form pieces

type Handler<E extends Event = Event> = (event: E) => void;

const valueOf = (e: Event) => (e.target as HTMLInputElement).value;
const checkedOf = (e: Event) => (e.target as HTMLInputElement).checked;

/** `<p class="hint">` in one of three tones. */
export function hint(text: string, tone: "faint" | "muted" | "danger" = "faint", role?: "status" | "alert"): HTMLElement {
  return h("span", { class: `hint hint-${tone}`, role: role ?? null }, text);
}

export function note(...children: Child[]): HTMLElement {
  return h("p", { class: "hint hint-faint" }, ...children);
}

export function checkbox(label: Child, checked: boolean, onChange: (on: boolean) => void, attrs: Attrs = {}): HTMLElement {
  return h(
    "label",
    { class: "check" },
    h("input", { type: "checkbox", checked, onchange: (e: Event) => onChange(checkedOf(e)), ...attrs }),
    label,
  );
}

export interface TextOptions {
  value: string;
  onInput: (value: string) => void;
  invalid?: boolean;
  class?: string;
  attrs?: Attrs;
  multiline?: number;
}

export function textInput(o: TextOptions): HTMLInputElement | HTMLTextAreaElement {
  const cls = `input-base input-sm${o.invalid ? " invalid" : ""}${o.class ? ` ${o.class}` : ""}`;
  const common = { class: cls, value: o.value, "aria-invalid": o.invalid ?? false, oninput: (e: Event) => o.onInput(valueOf(e)), ...o.attrs };
  return o.multiline ? h("textarea", { rows: o.multiline, ...common }) : h("input", { type: "text", ...common });
}

/** A labelled field: name (and an aside), then the control under it. */
export function field(label: string, control: Child, aside?: string, cls = ""): HTMLElement {
  return h(
    "label",
    { class: `afield${cls ? ` ${cls}` : ""}` },
    h("span", { class: "afield-name" }, label),
    aside ? h("span", { class: "afield-aside" }, aside) : null,
    control,
  );
}

/** A primary or ghost button that shows `busyText` while busy. */
export function button(
  label: Child,
  onClick: Handler<MouseEvent>,
  o: { ghost?: boolean; disabled?: boolean; busy?: boolean; busyText?: string; icon?: IconName; attrs?: Attrs; cls?: string } = {},
): HTMLButtonElement {
  return h(
    "button",
    {
      type: "button",
      class: `${o.ghost ? "btn-ghost" : "btn-pill"} btn-sm${o.cls ? ` ${o.cls}` : ""}`,
      disabled: !!o.disabled || !!o.busy,
      onclick: onClick,
      ...o.attrs,
    },
    o.icon ? iconEl(o.icon, "icon-sm", 1.8) : null,
    o.busy && o.busyText ? o.busyText : label,
  );
}

/** A small round icon-only button (move, delete, edit). */
export function iconButton(name: IconName, label: string, onClick: Handler<MouseEvent>, o: { disabled?: boolean; danger?: boolean; small?: boolean } = {}): HTMLButtonElement {
  return h(
    "button",
    {
      type: "button",
      class: `round-btn${o.danger ? " round-danger" : ""}${o.small ? " round-sm" : ""}`,
      "aria-label": label,
      title: label,
      disabled: !!o.disabled,
      onclick: onClick,
    },
    iconEl(name, o.small ? "icon-xs" : "icon-sm", 1.65),
  );
}

export const row = (...children: Child[]) => h("div", { class: "editor-actions" }, ...children);
export const legend = (text: string) => h("legend", { class: "legend" }, text);
