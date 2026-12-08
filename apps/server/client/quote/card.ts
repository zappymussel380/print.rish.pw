/**
 * One model in the quote: preview (tinted thumbnail or 3D view), upload and
 * ingest status, size, live slice stats with the line price, and its print
 * settings. Built once per model and updated in place from the store.
 */
import { formatDuration, formatGrams, formatPaise, priceLine, settingsKey, type SupportMode } from "@print/shared";
import { formatBytes, formatDimensions, formatVolume } from "../../lib/format";
import type { PublicCatalog } from "./catalog";
import { attr, h, iconEl, text } from "./dom";
import { previewColour, tintThumbPixels } from "./preview-colour";
import { settingsPanel, type SettingsPanel } from "./settings";
import { isIngestPending, remove, sliceCacheKey, type QuoteModel, type QuoteState, type SliceState } from "./store";
import { deleteModel, uploadQueueMessage } from "./upload-client";
import type { ViewerHandle } from "./viewer";

type PreviewMode = "viewer" | "thumb" | "box" | "alert";

export interface ModelCard {
  el: HTMLLIElement;
  update(model: QuoteModel, state: QuoteState): void;
  dispose(): void;
}

export function modelCard(initial: QuoteModel, catalog: PublicCatalog): ModelCard {
  let model = initial;
  let view3d = false;
  let wireframe = false;
  let removing = false;
  let viewer: ViewerHandle | null = null;
  let viewerLoad = 0;
  let previewMode: PreviewMode | null = null;
  let thumbKey = "";
  let status: QuoteModel["status"] | null = null;
  let ready: ReturnType<typeof readySection> | null = null;
  const { pricing } = catalog;
  const bedMm = pricing.printers[pricing.defaultPrinterId]?.bedMm;

  const preview = h("div", { class: "card-preview-body" });
  const toggle3d = h("button", { type: "button", class: "chip chip-accent chip-btn", "aria-pressed": "false" }, "3D view");
  const toggleWire = h("button", { type: "button", class: "chip chip-btn", "aria-pressed": "false", hidden: true }, "Wire");
  const chips = h("div", { class: "card-chips", hidden: true }, toggle3d, toggleWire);

  const name = h("p", { class: "card-name" });
  const meta = h("p", { class: "card-meta" });
  const removeBtn = h("button", { type: "button", class: "card-remove" }, iconEl("trash", "icon-sm"));
  const statusArea = h("div");

  const el = h(
    "li",
    { class: "tile card" },
    h(
      "div",
      { class: "card-grid" },
      h("div", { class: "card-preview" }, preview, chips),
      h(
        "div",
        { class: "card-body" },
        h("div", { class: "card-head" }, h("div", { class: "card-title" }, name, meta), removeBtn),
        statusArea,
      ),
    ),
  );

  const tint = () => {
    const chosen = catalog.materials.find((m) => m.id === model.config.material)?.colours.find((c) => c.id === model.config.colour);
    return previewColour(chosen?.stops?.[0] ?? chosen?.hex);
  };

  const closeViewer = () => {
    viewerLoad++;
    viewer?.dispose();
    viewer = null;
  };

  const renderPreview = (state: QuoteState) => {
    const server = model.server;
    const hasSlicedOnce =
      !!server && Object.entries(state.slices).some(([k, v]) => k.startsWith(`${server.id}::`) && v.status === "done");
    const mode: PreviewMode =
      model.status === "ready" && server && view3d
        ? "viewer"
        : hasSlicedOnce && server
          ? "thumb"
          : model.status === "error"
            ? "alert"
            : "box";
    const colour = tint();
    if (mode !== previewMode) {
      if (previewMode === "viewer") closeViewer();
      previewMode = mode;
      thumbKey = "";
      if (mode === "viewer") {
        const load = ++viewerLoad;
        preview.replaceChildren(h("div", { class: "card-placeholder" }, iconEl("loader", "icon-lg spin")));
        void import("./viewer").then(({ mountViewer }) => {
          if (load !== viewerLoad) return;
          viewer = mountViewer(preview, { modelId: server!.id, format: server!.format, wireframe, colour });
        });
      } else if (mode === "box" || mode === "alert") {
        preview.replaceChildren(
          h("div", { class: "card-placeholder" }, mode === "alert" ? iconEl("alertTriangle", "card-alert", 1.4) : iconEl("box", "card-box", 1.2)),
        );
      }
    }
    if (mode === "viewer") {
      viewer?.setColour(colour);
      viewer?.setWireframe(wireframe);
    } else if (mode === "thumb") {
      const src = `/api/models/${server!.id}/thumb`;
      const key = `${src}|${colour}`;
      if (key !== thumbKey) {
        thumbKey = key;
        renderThumb(src, colour, key);
      }
    }
    chips.hidden = !(model.status === "ready" && server);
    text(toggle3d, view3d ? "Image" : "3D view");
    attr(toggle3d, "aria-pressed", view3d ? "true" : "false");
    toggleWire.hidden = !view3d;
    text(toggleWire, wireframe ? "Solid" : "Wire");
    attr(toggleWire, "aria-pressed", wireframe ? "true" : "false");
  };

  /** The server's grey thumbnail, recoloured in the browser to the chosen
   *  filament. Shows the grey image until the tint is ready, or if it fails. */
  const renderThumb = (src: string, colour: string | null, key: string) => {
    let img = preview.querySelector<HTMLImageElement>("img.card-thumb");
    if (!img) {
      img = h("img", { class: "card-thumb", alt: "" });
      preview.replaceChildren(img);
    }
    img.alt = `Preview of ${model.fileName}`;
    if (!img.src.endsWith(src) || !colour) img.src = src;
    if (!colour) return;
    const source = new Image();
    source.onload = () => {
      if (thumbKey !== key) return;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = source.naturalWidth;
        canvas.height = source.naturalHeight;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(source, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        tintThumbPixels(pixels.data, colour);
        ctx.putImageData(pixels, 0, 0);
        img!.src = canvas.toDataURL("image/png");
      } catch {
        // A canvas that can't be read keeps the grey image.
      }
    };
    source.src = src;
  };

  let lastState: QuoteState | null = null;
  toggle3d.addEventListener("click", () => {
    view3d = !view3d;
    if (lastState) renderPreview(lastState);
  });
  toggleWire.addEventListener("click", () => {
    wireframe = !wireframe;
    if (lastState) renderPreview(lastState);
  });

  removeBtn.addEventListener("click", async () => {
    removing = true;
    renderRemove();
    try {
      if (model.status === "ready" && model.server) await deleteModel(model.server.id);
      remove(model.key);
    } catch {
      removing = false;
      renderRemove();
    }
  });
  const renderRemove = () => {
    const pending = isIngestPending(model.status);
    removeBtn.disabled = removing || pending;
    attr(removeBtn, "aria-label", `Remove ${model.fileName}`);
    attr(removeBtn, "title", pending ? "Available after model checking finishes" : null);
    const want = removing ? "loader" : "trash";
    if (removeBtn.dataset.icon !== want) {
      removeBtn.dataset.icon = want;
      removeBtn.replaceChildren(iconEl(want, removing ? "icon-sm spin" : "icon-sm"));
    }
  };

  // Status area: rebuilt when the status changes, updated in place otherwise.
  let uploadBar: ReturnType<typeof uploadProgress> | null = null;
  let ingestLine: HTMLParagraphElement | null = null;
  let errorLine: HTMLParagraphElement | null = null;

  const renderStatus = (state: QuoteState) => {
    if (model.status !== status || (model.status === "ready" && !ready)) {
      status = model.status;
      uploadBar = null;
      ingestLine = null;
      errorLine = null;
      ready = null;
      if (status === "uploading") {
        uploadBar = uploadProgress();
        statusArea.replaceChildren(uploadBar.el);
      } else if (status === "queued" || status === "processing") {
        ingestLine = h("p", { class: "card-status", role: "status", "aria-live": "polite", "aria-atomic": "true" });
        statusArea.replaceChildren(ingestLine);
      } else if (status === "error") {
        errorLine = h("p", { class: "card-error", "aria-live": "polite" });
        statusArea.replaceChildren(errorLine);
      } else if (status === "ready" && model.server) {
        ready = readySection(model, catalog, bedMm);
        statusArea.replaceChildren(ready.el);
      } else {
        statusArea.replaceChildren();
      }
    }
    uploadBar?.update(model.progress);
    if (ingestLine) {
      text(
        ingestLine,
        model.status === "queued" ? uploadQueueMessage(model.modelsAhead ?? 0, model.processorOnline) : "Checking your model.",
      );
    }
    if (errorLine) text(errorLine, model.error ?? "Upload failed");
    ready?.update(model, state);
  };

  const update = (next: QuoteModel, state: QuoteState) => {
    model = next;
    lastState = state;
    text(name, model.fileName);
    attr(name, "title", model.fileName);
    text(meta, `${model.server ? `${model.server.format.toUpperCase()} · ` : ""}${formatBytes(model.sizeBytes)}`);
    renderRemove();
    renderStatus(state);
    renderPreview(state);
  };

  update(initial, { models: [initial], slices: {}, shipping: null });
  return { el, update, dispose: closeViewer };
}

function uploadProgress() {
  const fill = h("div", { class: "bar-fill" });
  const bar = h("div", { class: "bar", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100 }, fill);
  const label = h("span");
  const pct = h("span", { class: "tabular" });
  const el = h("div", { class: "mt-4" }, bar, h("p", { class: "bar-caption" }, label, ": ", pct));
  return {
    el,
    update(progress: number) {
      const value = Math.round(progress * 100);
      attr(bar, "aria-valuenow", String(value));
      fill.style.width = `${value}%`;
      text(label, value >= 100 ? "Finishing upload" : "Uploading");
      text(pct, `${value}%`);
    },
  };
}

/** Dimensions, slice stats and settings for a ready model. */
function readySection(model: QuoteModel, catalog: PublicCatalog, bedMm: readonly number[] | undefined) {
  const server = model.server!;
  const facts = h(
    "div",
    { class: "card-facts" },
    h("span", null, formatDimensions(server.bboxMm)),
    h("span", null, formatVolume(server.volumeCm3)),
    server.partCount && server.partCount > 1
      ? h("span", { title: "Parts from your file, arranged onto the plate and priced together" }, `${server.partCount} parts`)
      : null,
    !server.fitsBed
      ? h(
          "span",
          { class: "card-oversize" },
          iconEl("alertTriangle", "icon-xs"),
          bedMm ? `Larger than the ${bedMm.join(" × ")} mm bed` : "Larger than the printer's bed",
        )
      : null,
  );
  const stats = statsRow();
  const settings: SettingsPanel = settingsPanel(model, catalog);
  const el = h("div", null, facts, stats.el, h("div", { class: "card-settings" }, settings.el));
  return {
    el,
    update(next: QuoteModel, state: QuoteState) {
      const slice = state.slices[sliceCacheKey(server.id, settingsKey(next.config))];
      const line =
        slice?.status === "done" && slice.result
          ? priceLine({ modelId: server.id, config: next.config, stats: slice.result }, catalog.pricing)
          : null;
      stats.update(slice, line, next.config.supports);
      settings.update(next);
    },
  };
}

function statsRow() {
  const stat = (icon: "weight" | "clock" | "indianRupee", label: string) => {
    const value = h("span", { class: "stat-value" });
    return { el: h("div", { class: "stat" }, h("span", { class: "stat-label" }, iconEl(icon, "icon-sm"), label), value), value };
  };
  const grams = stat("weight", "Filament");
  const time = stat("clock", "Print time");
  const price = stat("indianRupee", "Line price");
  const note = h("p", { class: "stat-note", hidden: true });
  const failure = h("p", { class: "stat-failed", hidden: true });

  const message = h("span", { class: "slice-message" });
  const percent = h("span", { class: "slice-percent" });
  const fill = h("div", { class: "bar-fill bar-fill-slice" });
  const bar = h("div", { class: "bar", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100 }, fill);
  const progress = h("div", { class: "slice-progress", "aria-live": "polite" }, h("div", { class: "slice-head" }, message, percent), bar);

  const el = h("div", { class: "stats", "aria-live": "polite" }, grams.el, time.el, price.el, note, progress, failure);
  const show = (target: HTMLElement, value: string | null, failed: boolean) => {
    if (failed) {
      text(target, "—");
    } else if (value !== null) {
      text(target, value);
    } else if (!target.querySelector(".skeleton")) {
      target.replaceChildren(h("span", { class: "skeleton skel" }));
    }
  };
  return {
    el,
    update(slice: SliceState | undefined, line: ReturnType<typeof priceLine> | null, supports: SupportMode) {
      const failed = slice?.status === "failed";
      const pending = !slice || !["done", "failed"].includes(slice.status);
      show(grams.value, line ? formatGrams(line.totalGrams) : null, failed);
      show(time.value, line ? formatDuration(line.totalPrintSeconds) : null, failed);
      show(price.value, line ? formatPaise(line.subtotalPaise) : null, failed);

      // What the slicer did about supports: they're filament the customer pays for.
      const supportGrams = slice?.status === "done" ? slice.result?.supportGrams : undefined;
      const supportNote =
        line && supports !== "off" && supportGrams != null
          ? supportGrams > 0
            ? `Includes about ${formatGrams(supportGrams)} of supports per print, which the slicer added under overhangs.`
            : "No supports needed for this part."
          : "";
      text(note, supportNote);
      note.hidden = !supportNote;

      progress.hidden = !(pending && !failed);
      if (!progress.hidden) {
        const pct = Math.min(99, Math.max(0, slice?.progress?.percent ?? 0));
        const msg = slice?.progress?.message ?? "Waiting for a slicer";
        text(message, msg);
        attr(message, "title", msg);
        text(percent, `${pct}%`);
        fill.style.width = `${pct}%`;
        attr(bar, "aria-label", `Slicing: ${msg}`);
        attr(bar, "aria-valuenow", String(pct));
      }
      failure.hidden = !failed;
      if (failed) text(failure, slice?.error?.message ?? "Slicing failed. Adjust settings and try again.");
    },
  };
}
