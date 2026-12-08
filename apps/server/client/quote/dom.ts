/** A small element builder for the quote pages' client modules. */
import { ICON_BODIES, type IconName } from "../../pages/icons";

export type Child = Node | string | number | null | undefined | false | Child[];
type AttrValue = string | number | boolean | null | undefined;
export type Attrs = Record<string, AttrValue | EventListener | ((event: never) => void)>;

/** `h("button", { class: "chip", onclick: fn, "aria-pressed": true }, "Label")`.
 *  `on*` functions become listeners; `true` sets an empty attribute; `false`,
 *  null and undefined leave it out. Text children are never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (typeof value === "function") el.addEventListener(name.slice(2), value as EventListener);
      else if (name === "value" && "value" in el) (el as HTMLInputElement).value = String(value ?? "");
      else if (value === true) el.setAttribute(name, name.startsWith("aria-") ? "true" : "");
      else if (value !== false && value != null) el.setAttribute(name, String(value));
      else if (name.startsWith("aria-") && value === false) el.setAttribute(name, "false");
    }
  }
  append(el, children);
  return el;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child == null || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else parent.appendChild(typeof child === "object" ? child : document.createTextNode(String(child)));
  }
}

/** Replace an element's children. */
export function fill(parent: Element, ...children: Child[]): void {
  parent.replaceChildren();
  append(parent, children);
}

const SVG = "http://www.w3.org/2000/svg";

/** A decorative Lucide icon (aria-hidden), as the server's icon() renders it. */
export function iconEl(name: IconName, className = "icon", strokeWidth = 1.65): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": String(strokeWidth),
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    class: className,
  })) svg.setAttribute(k, v);
  svg.innerHTML = ICON_BODIES[name];
  return svg;
}

/** Set an attribute only when it changes (keeps the DOM quiet for observers). */
export function attr(el: Element, name: string, value: string | boolean | null): void {
  if (value === null || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  const v = value === true ? "" : value;
  if (el.getAttribute(name) !== v) el.setAttribute(name, v);
}

export function text(el: Element, value: string): void {
  if (el.textContent !== value) el.textContent = value;
}

/** JSON the server embedded in `<script type="application/json" id=…>`. */
export function pageData<T>(id: string): T {
  const el = document.getElementById(id);
  if (!el?.textContent) throw new Error(`missing #${id}`);
  return JSON.parse(el.textContent) as T;
}
