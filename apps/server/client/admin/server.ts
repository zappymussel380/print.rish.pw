/**
 * Admin → Settings → Server, and the pieces the setup tour shares with it: the
 * web address customers use, which reverse proxy to trust for visitors' real
 * addresses, and the printer. They live in data/config/settings.json; saving
 * one restarts the shop for a few seconds (the container applies the file),
 * so the page waits for the server to come back. Settings the container's
 * environment sets are shown locked.
 */
import type { PrinterChoice, ProxyMode, RealIpHeader } from "@print/shared";
import type { ServerSettingsView } from "../../lib/server-settings";
import { api, button, checkbox, field, h, hint, messageOf, note, renderer, textInput, type Child, type Editor } from "./kit";

const SERVER_API = "/api/admin/server-settings";

// ------------------------------------------------------------ restarting

/** The running server's boot id (/api/health): it changes on every restart. */
export async function currentBoot(): Promise<string | null> {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    return ((await res.json()) as { boot?: string }).boot ?? null;
  } catch {
    return null;
  }
}

/** Resolves true once a restarted server answers (a new boot id), or false
 *  after `timeoutMs`. */
export async function waitForRestart(before: string | null, timeoutMs = 180_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (!res.ok) continue;
      const boot = ((await res.json()) as { boot?: string }).boot ?? null;
      if (boot && boot !== before) return true;
    } catch {
      // restarting: not answering yet
    }
  }
  return false;
}

/** Save a change to the server settings and wait for the restart it causes.
 *  Null when the shop is back with it, else what went wrong. */
export async function saveServerSettings(change: Record<string, unknown>): Promise<{ error: string | null; slow: boolean }> {
  const before = await currentBoot();
  const result = await api(SERVER_API, { method: "PUT", json: change });
  if (!result.ok) return { error: messageOf(result, "Saving failed."), slow: false };
  return { error: null, slow: !(await waitForRestart(before)) };
}

// --------------------------------------------------------- printer picker

const vendorLabel = (v: string) => (v === "BBL" ? "Bambu Lab" : v);
/** "Prusa MK4": OrcaSlicer's model names usually carry the brand already. */
export const printerLabel = (p: PrinterChoice) => {
  const vendor = vendorLabel(p.vendor);
  return p.model.toLowerCase().startsWith(vendor.toLowerCase()) ? p.model : `${vendor} ${p.model}`;
};
const presetLabel = (machine: string) => machine.replace(/ ?0\.4 nozzle$/, "");

let printerList: Promise<PrinterChoice[] | null> | null = null;
/** Every printer OrcaSlicer ships that the shop can be set up with. */
export function loadPrinters(): Promise<PrinterChoice[] | null> {
  printerList ??= api<{ printers: PrinterChoice[] }>("/api/admin/printers").then((r) => (r.ok && r.data ? r.data.printers : null));
  return printerList;
}

export interface PickerState {
  printers: PrinterChoice[] | null;
  failed: boolean;
  query: string;
}

export function newPicker(rerender: () => void): PickerState {
  const state: PickerState = { printers: null, failed: false, query: "" };
  void loadPrinters().then((list) => {
    if (list) state.printers = list;
    else state.failed = true;
    rerender();
  });
  return state;
}

/** Search OrcaSlicer's printers (built into the image) and pick one. */
export function printerPicker(state: PickerState, value: string, onPick: (machine: string) => void, rerender: () => void, disabled = false): Child {
  if (state.failed) return hint("Couldn't load the printer list.", "danger", "alert");
  const words = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = (state.printers ?? [])
    .filter((p) => {
      const text = `${vendorLabel(p.vendor)} ${p.model} ${p.machine}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .slice(0, 60);
  const current = state.printers?.find((p) => p.machine === value);
  return h(
    "div",
    { class: "stack-2" },
    h("input", {
      type: "search",
      class: "input-base input-sm",
      value: state.query,
      "data-k": "printer-search",
      placeholder: state.printers ? `Search ${state.printers.length} printers — e.g. "prusa mk4" or "ender 3"` : "Loading printers…",
      "aria-label": "Search printers",
      disabled: disabled || !state.printers,
      oninput: (e: Event) => {
        state.query = (e.target as HTMLInputElement).value;
        rerender();
      },
    }),
    current
      ? h("p", { class: "text-sm" }, "Selected: ", h("b", null, printerLabel(current)), " ", h("span", { class: "hint hint-faint" }, `(${current.machine}, ${current.bed.replace(/x/g, " × ")} mm)`))
      : null,
    state.query.trim() !== ""
      ? h(
          "ul",
          { class: "picker-list", role: "listbox", "aria-label": "Printers", "data-scroll": true },
          hits.length === 0 ? h("li", { class: "hint hint-faint picker-empty" }, "No printer matches. Try fewer words, or upload your own preset.") : null,
          hits.map((p) =>
            h(
              "li",
              null,
              h(
                "button",
                {
                  type: "button",
                  role: "option",
                  class: `picker-option${p.machine === value ? " accent" : ""}`,
                  "aria-selected": p.machine === value,
                  disabled,
                  onclick: () => {
                    state.query = "";
                    onPick(p.machine);
                  },
                },
                h("span", null, printerLabel(p), presetLabel(p.machine) !== p.model ? h("span", { class: "hint hint-faint ml-2" }, presetLabel(p.machine)) : null),
                h("span", { class: "hint hint-faint nowrap" }, `${p.bed.replace(/x/g, " × ")} mm`),
              ),
            ),
          ),
        )
      : null,
  );
}

// ------------------------------------------------------------- the editor

const PROXY_OPTIONS: { mode: ProxyMode; label: string; hint: string }[] = [
  { mode: "none", label: "No reverse proxy", hint: "Visitors connect straight to this container." },
  {
    mode: "host",
    label: "A reverse proxy on this computer",
    hint: "SWAG, Nginx Proxy Manager, Caddy or cloudflared on the same machine, reaching the published port.",
  },
  { mode: "address", label: "A reverse proxy at another address", hint: "Another machine, or a proxy container with its own IP." },
];

export function mountServer(ed: Editor, initial: ServerSettingsView): void {
  const { locked, editable } = initial;
  const s = {
    site: initial.settings.siteAddress,
    mode: initial.settings.proxy.mode,
    address: initial.settings.proxy.address,
    header: initial.settings.proxy.header,
    lan: initial.settings.proxy.lanAccess,
    own: initial.settings.printer.machine === "",
    machine: initial.settings.printer.machine,
    multi: initial.settings.printer.multiMaterial,
    name: initial.settings.printer.displayName,
    state: "idle" as "idle" | "saving" | "restarting" | "slow",
    error: null as string | null,
  };
  if (initial.settings.siteAddress === "" && !locked.siteAddress && editable) ed.details.open = true;

  const save = async () => {
    s.error = null;
    s.state = "saving";
    render();
    const body: Record<string, unknown> = {};
    if (!locked.siteAddress) body.siteAddress = s.site;
    if (!locked.proxy) body.proxy = { mode: s.mode, address: s.address, header: s.header, lanAccess: s.lan };
    if (!locked.printer) body.printer = { machine: s.own ? "" : s.machine, multiMaterial: s.multi, displayName: s.name };
    s.state = "restarting";
    render();
    const { error, slow } = await saveServerSettings(body);
    if (error) {
      s.error = error;
      s.state = "idle";
    } else if (slow) s.state = "slow";
    else location.reload();
    render();
  };

  const lockNote = (on: boolean, variable: string) => (on ? note(`Set by ${variable} in the container's environment; change it there.`) : null);
  const radio = (name: string, checked: boolean, label: string, aside: string, onPick: () => void, disabled: boolean) =>
    h(
      "label",
      { class: "check check-top" },
      h("input", { type: "radio", name, checked, disabled, onchange: onPick }),
      h("span", null, label, h("span", { class: "hint hint-faint block" }, aside)),
    );

  let picker: PickerState;
  const view = (): Child[] => {
    const busy = s.state !== "idle" && s.state !== "slow";
    const proxyOff = locked.proxy || !editable || busy;
    const printerOff = locked.printer || !editable || busy;
    return [
      !editable ? note("These are set by the container on this install.") : null,
      field(
        "Web address",
        h("input", {
          type: "url",
          class: "input-base input-sm",
          value: s.site,
          placeholder: "https://print.example.com",
          disabled: locked.siteAddress || !editable || busy,
          oninput: (e: Event) => (s.site = (e.target as HTMLInputElement).value),
        }),
        "What customers type, for links in PDFs, emails and messages.",
      ),
      lockNote(locked.siteAddress, "APP_ORIGIN"),
      h(
        "fieldset",
        { class: "stack-2" },
        h("legend", { class: "legend" }, "Reverse proxy"),
        note("Who to believe about a visitor's real address (for fair rate limits). Get this wrong and everyone shares one address."),
        PROXY_OPTIONS.map((o) =>
          radio("proxy-mode", s.mode === o.mode, o.label, o.hint, () => {
            s.mode = o.mode;
            render();
          }, proxyOff),
        ),
        s.mode === "address"
          ? field("Proxy's IP address", textInput({ value: s.address, attrs: { placeholder: "192.168.1.20", disabled: proxyOff }, onInput: (v) => (s.address = v) }))
          : null,
        s.mode !== "none"
          ? [
              field(
                "Header with the visitor's address",
                h(
                  "select",
                  {
                    class: "input-base input-sm input-auto",
                    disabled: proxyOff,
                    onchange: (e: Event) => (s.header = (e.target as HTMLSelectElement).value as RealIpHeader),
                  },
                  h("option", { value: "X-Real-IP", selected: s.header === "X-Real-IP" }, "X-Real-IP (nginx, SWAG, Caddy, NPM)"),
                  h("option", { value: "CF-Connecting-IP", selected: s.header === "CF-Connecting-IP" }, "CF-Connecting-IP (Cloudflare Tunnel)"),
                ),
              ),
              checkbox("Also open to devices on my network directly", s.lan, (on) => (s.lan = on), { disabled: proxyOff }),
            ]
          : null,
        lockNote(locked.proxy, "TRUSTED_PROXY_CIDR"),
      ),
      h(
        "fieldset",
        { class: "stack-2" },
        h("legend", { class: "legend" }, "Printer"),
        radio("printer-source", !s.own, "One of OrcaSlicer's printers", "Its own machine and process presets are set up for you.", () => {
          s.own = false;
          render();
        }, printerOff),
        radio("printer-source", s.own, "My own OrcaSlicer printer preset", "Upload it in Filament → Slicer profiles or the setup tour.", () => {
          s.own = true;
          render();
        }, printerOff),
        !s.own
          ? [
              printerPicker(picker, s.machine, (m) => {
                s.machine = m;
                render();
              }, () => render(), printerOff),
              checkbox("It has an AMS, MMU or tool changer (automatic multicolour)", s.multi, (on) => (s.multi = on), { disabled: printerOff }),
            ]
          : null,
        field("Name customers see", textInput({ value: s.name, attrs: { maxlength: 60, disabled: printerOff }, onInput: (v) => (s.name = v) }), "Optional, e.g. “Voron 2.4 300”."),
        lockNote(locked.printer, "PRINTER_MACHINE"),
      ),
      h(
        "div",
        { class: "editor-actions" },
        button("Save and restart", () => void save(), {
          disabled: !editable || busy || (!s.own && !locked.printer && s.machine === ""),
          busy,
          busyText: s.state === "saving" ? "Saving…" : "Restarting the shop…",
        }),
        hint(
          s.state === "restarting"
            ? "Applying — this takes a few seconds (longer when the printer changes)."
            : s.state === "slow"
              ? "Saved, but the shop is taking a while to come back. Reload the page in a minute."
              : "Saving restarts the shop for a few seconds.",
        ),
        s.error ? hint(s.error, "danger", "alert") : null,
      ),
    ];
  };
  picker = newPicker(() => render());
  const render = renderer(ed.body, view);
}
