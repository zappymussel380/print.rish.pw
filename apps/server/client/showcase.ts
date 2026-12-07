/**
 * The showcase grid's full-size viewer: a native <dialog> (focus trap,
 * Escape and an inert background come from the platform) with wheel, pinch,
 * double-tap zoom and drag-to-pan. Port of the React Lightbox.
 */
import { ICON_BODIES } from "../pages/icons";

const MIN_ZOOM = 1;
const MAX_ZOOM = 6;
/** Where a double-tap lands. Enough to read a layer line, short of pixel soup. */
const TAP_ZOOM = 2.5;
/** Must match the transition durations in site.css (.lightbox-*). */
const TRANSITION_MS = 240;

interface Print {
  id: string;
  caption: string;
  detail: string;
}
interface View {
  zoom: number;
  x: number;
  y: number;
}
const RESET: View = { zoom: 1, x: 0, y: 0 };
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function svg(name: keyof typeof ICON_BODIES): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" class="icon" aria-hidden="true">${ICON_BODIES[name]}</svg>`;
}

function setup(grid: HTMLElement) {
  const tiles = [...grid.querySelectorAll<HTMLElement>("li[data-id]")];
  const prints: Print[] = tiles.map((tile) => ({
    id: tile.dataset.id ?? "",
    caption: tile.dataset.caption ?? "",
    detail: tile.dataset.detail ?? "",
  }));
  if (prints.length === 0) return;

  const dialog = document.createElement("dialog");
  dialog.className = "lightbox";
  dialog.innerHTML = `
    <div class="lightbox-ground" aria-hidden="true"></div>
    <div class="lightbox-stage"><img alt="" draggable="false"></div>
    <div class="lightbox-chrome">
      <div class="lightbox-bar">
        <div class="lightbox-text"><p></p><p></p></div>
        <button type="button" class="lightbox-btn" aria-label="Close" data-close>${svg("x")}</button>
      </div>
      ${
        prints.length > 1
          ? `<button type="button" class="lightbox-btn lightbox-arrow left" aria-label="Previous photo" data-step="-1">${svg("chevronLeft")}</button>
             <button type="button" class="lightbox-btn lightbox-arrow right" aria-label="Next photo" data-step="1">${svg("chevronRight")}</button>`
          : ""
      }
    </div>`;
  document.body.append(dialog);

  const stage = dialog.querySelector<HTMLElement>(".lightbox-stage")!;
  const image = stage.querySelector("img")!;
  const [captionLine, detailLine] = dialog.querySelectorAll<HTMLElement>(".lightbox-text p");

  let index = -1;
  let view: View = RESET;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreScroll: (() => void) | null = null;
  // Live pointers on the stage: one is a pan, two are a pinch.
  const pointers = new Map<number, { x: number; y: number }>();
  let pinchDistance = 0;
  // Set once a gesture has moved far enough to be a drag, so the click that
  // ends a pan is not mistaken for a click on the ground.
  let dragged = false;
  let interacting = false;

  const zoomed = () => view.zoom > MIN_ZOOM + 0.001;

  function renderView() {
    image.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`;
    // Ease a double-tap or wheel step, but follow a drag or pinch exactly.
    image.style.transition = interacting ? "none" : `transform ${TRANSITION_MS}ms cubic-bezier(0.16,1,0.3,1)`;
    stage.classList.toggle("zoomed", zoomed());
    stage.classList.toggle("dragging", interacting);
    renderText();
  }

  function renderText() {
    const print = prints[index];
    if (!print || !captionLine || !detailLine) return;
    captionLine.textContent = print.caption;
    detailLine.textContent = `${print.detail}${prints.length > 1 ? ` · ${index + 1} of ${prints.length}` : ""}${
      zoomed() ? ` · ${view.zoom.toFixed(1)}×` : ""
    }`;
  }

  function show(at: number) {
    index = at;
    view = RESET;
    const print = prints[at]!;
    image.src = `/api/showcase/${print.id}/photo`;
    image.alt = print.caption;
    dialog.setAttribute("aria-label", `${print.caption}, full size`);
    renderView();
  }

  function open(at: number) {
    clearTimeout(closeTimer);
    show(at);
    if (!dialog.open) dialog.showModal();
    if (!restoreScroll) {
      // showModal() makes the page inert but does not stop it scrolling, and
      // hiding the scrollbar must not shift the page sideways.
      const { style } = document.documentElement;
      const previous = { overflow: style.overflow, paddingRight: style.paddingRight };
      const gutter = window.innerWidth - document.documentElement.clientWidth;
      style.overflow = "hidden";
      if (gutter > 0) style.paddingRight = `${gutter}px`;
      restoreScroll = () => {
        style.overflow = previous.overflow;
        style.paddingRight = previous.paddingRight;
      };
    }
    requestAnimationFrame(() => dialog.classList.add("shown"));
  }

  function close() {
    if (!dialog.open || !dialog.classList.contains("shown")) return;
    // Fade out as the reader left it; close only once the exit has played.
    dialog.classList.remove("shown");
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      dialog.close();
      restoreScroll?.();
      restoreScroll = null;
      tiles[index]?.querySelector("button")?.focus();
    }, TRANSITION_MS);
  }

  const step = (delta: number) => show((index + delta + prints.length) % prints.length);

  /** Scale by `factor` about a viewport point, keeping what is under it pinned. */
  function zoomBy(factor: number, clientX: number, clientY: number) {
    const rect = stage.getBoundingClientRect();
    const cx = clientX - rect.left - rect.width / 2;
    const cy = clientY - rect.top - rect.height / 2;
    const zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (zoom === view.zoom) return;
    if (zoom === MIN_ZOOM) view = RESET; // fully out is always centred
    else {
      const ratio = zoom / view.zoom;
      view = { zoom, x: cx - (cx - view.x) * ratio, y: cy - (cy - view.y) * ratio };
    }
    renderView();
  }

  /** Is this viewport point over the photo? Pointer capture retargets the
   *  click to the stage, so geometry is the only reliable test. */
  function overImage(x: number, y: number) {
    const rect = image.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  tiles.forEach((tile, at) => tile.querySelector("button")?.addEventListener("click", () => open(at)));

  // Escape fires `cancel`: play the exit instead of snapping shut.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (prints.length < 2) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      step(event.key === "ArrowRight" ? 1 : -1);
    }
  });
  dialog.querySelector("[data-close]")?.addEventListener("click", close);
  for (const button of dialog.querySelectorAll<HTMLElement>("[data-step]")) {
    button.addEventListener("click", () => step(Number(button.dataset.step)));
  }

  stage.addEventListener("click", (event) => {
    if (dragged || overImage(event.clientX, event.clientY)) return;
    close();
  });
  stage.addEventListener("dblclick", (event) => {
    if (!overImage(event.clientX, event.clientY)) return;
    zoomBy(zoomed() ? MIN_ZOOM / view.zoom : TAP_ZOOM, event.clientX, event.clientY);
  });
  stage.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      // Exponential, so each notch is the same proportional step in and out.
      zoomBy(Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY);
    },
    { passive: false },
  );

  stage.addEventListener("pointerdown", (event) => {
    dragged = false;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    stage.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDistance = Math.hypot(a!.x - b!.x, a!.y - b!.y);
    }
    interacting = true;
    renderView();
  });
  stage.addEventListener("pointermove", (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      if (pinchDistance > 0 && distance > 0) zoomBy(distance / pinchDistance, (a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
      pinchDistance = distance;
      return;
    }
    // One pointer pans only when there is something to pan; otherwise a
    // plain click still reads as a click.
    if (!zoomed()) return;
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) dragged = true;
    view = { ...view, x: view.x + dx, y: view.y + dy };
    renderView();
  });
  const endPointer = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchDistance = 0;
    if (pointers.size === 0) {
      interacting = false;
      renderView();
    }
  };
  stage.addEventListener("pointerup", endPointer);
  stage.addEventListener("pointercancel", endPointer);
}

for (const grid of document.querySelectorAll<HTMLElement>("[data-showcase]")) setup(grid);
