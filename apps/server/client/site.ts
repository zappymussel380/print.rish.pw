/** Every page: the theme toggle and the mobile menu. */
import { setIcon } from "./icons";

/* ---------- theme ---------- */

const STORAGE_KEY = "print-farm-theme";
type Preference = "system" | "light" | "dark";

function storedPreference(): Preference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

function applyPreference(preference: Preference): void {
  const root = document.documentElement;
  try {
    if (preference === "system") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Some in-app browsers block localStorage; the choice just won't persist.
  }
  if (preference === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", preference);
}

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
let preference = storedPreference();

/** system → the opposite of what the browser shows → the other one → system. */
function nextPreference(): Preference {
  const effective = preference === "system" ? (darkQuery.matches ? "dark" : "light") : preference;
  if (preference === "system") return effective === "dark" ? "light" : "dark";
  if (preference === "light") return "dark";
  return "system";
}

function renderToggle(button: HTMLButtonElement): void {
  const effective = preference === "system" ? (darkQuery.matches ? "dark" : "light") : preference;
  const next = nextPreference();
  const label = `Theme: ${preference === "system" ? `browser (${effective})` : preference}. Switch to ${
    next === "system" ? "browser theme" : `${next} theme`
  }`;
  button.setAttribute("aria-label", label);
  button.title = label;
  setIcon(button, preference === "system" ? "monitor" : effective === "light" ? "sun" : "moon");
}

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]")) {
  renderToggle(button);
  button.addEventListener("click", () => {
    preference = nextPreference();
    applyPreference(preference);
    renderToggle(button);
  });
  darkQuery.addEventListener("change", () => renderToggle(button));
}

/* ---------- mobile menu ---------- */

const menuButton = document.querySelector<HTMLButtonElement>("[data-menu-toggle]");
const mobileNav = document.getElementById("mobile-nav");
if (menuButton && mobileNav) {
  const setOpen = (open: boolean) => {
    mobileNav.hidden = !open;
    menuButton.setAttribute("aria-expanded", String(open));
    menuButton.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    setIcon(menuButton, open ? "x" : "menu");
  };
  menuButton.addEventListener("click", () => setOpen(mobileNav.hasAttribute("hidden")));
  // A page restored from the back/forward cache must not come back with the
  // menu it was left through still open.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) setOpen(false);
  });
}

// /materials: the filament matrix shows the reason behind the rating under
// the pointer (or the focused cell) in the strip under the table.
const matrixReason = document.querySelector<HTMLElement>("[data-matrix-reason]");
if (matrixReason) {
  let active: HTMLElement | null = null;
  const show = (cell: HTMLElement) => {
    active?.classList.remove("matrix-active");
    active = cell;
    cell.classList.add("matrix-active");
    // Server-rendered, escaped markup from the page's own data.
    matrixReason.innerHTML = cell.dataset.reason ?? "";
  };
  for (const cell of document.querySelectorAll<HTMLElement>("[data-matrix-cell]")) {
    cell.addEventListener("pointerenter", () => show(cell));
    cell.addEventListener("focus", () => show(cell));
  }
}
