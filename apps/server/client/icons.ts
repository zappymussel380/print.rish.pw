/** Swap the SVG icon inside a button for another, client side. */
import { ICON_BODIES, type IconName } from "../pages/icons";

export function setIcon(host: Element, name: IconName): void {
  const svg = host.querySelector("svg");
  if (svg) svg.innerHTML = ICON_BODIES[name];
}
