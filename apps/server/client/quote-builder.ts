/**
 * /quote: uploads, per-model cards with live slicing and pricing, the courier
 * estimate when the shop offers one, and the sticky quote summary. The page
 * markup is server-rendered (pages/quote.ts); this module brings it to life.
 */
import {
  formatDuration,
  formatGrams,
  formatPaise,
  formatTotal,
  MAX_QUANTITY,
  settingsKey,
  shippingParcelKey,
  withTax,
} from "@print/shared";
import { modelCard, type ModelCard } from "./quote/card";
import type { QuotePageData } from "./quote/catalog";
import { attr, h, iconEl, pageData, text } from "./quote/dom";
import { computePricing } from "./quote/pricing";
import { RollingValue } from "./quote/rolling";
import {
  addUploading,
  clear,
  getState,
  hydrate,
  isIngestPending,
  markError,
  markQueued,
  persist,
  remove,
  restoreModels,
  setProgress,
  setShipping,
  sliceCacheKey,
  subscribe,
  updateConfig,
  type QuoteState,
} from "./quote/store";
import { startSync } from "./quote/sync";
import { clientUid } from "./quote/uid";
import {
  clearSessionModels,
  deleteModel,
  hasAcceptedExtension,
  listSessionModels,
  uploadModel,
  type UploadedModelDto,
} from "./quote/upload-client";

const MAX_PARALLEL = 2;
const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });

const root = document.querySelector<HTMLElement>("[data-quote-builder]");
if (root) init(root);

function init(root: HTMLElement) {
  const data = pageData<QuotePageData>("quote-data");
  const { catalog } = data;

  hydrate();
  persist();
  let stopSync = startSync();

  const $ = <T extends Element>(selector: string) => root.querySelector<T>(selector)!;

  // ------------------------------------------------------------ dropzone
  const zone = $<HTMLElement>("[data-dropzone]");
  const input = $<HTMLInputElement>("[data-file-input]");
  const uploads = new Map<string, AbortController>();
  let rejected: string[] = [];
  const duplicates: { id: string; file: File; existingKey: string; name: string }[] = [];
  const atLimit = () => getState().models.length >= data.maxModels;

  const openPicker = () => {
    if (!atLimit()) input.click();
  };
  zone.addEventListener("click", (e) => {
    if (e.target !== input) openPicker();
  });
  zone.addEventListener("keydown", (e) => {
    if (e.target !== zone) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openPicker();
    }
  });
  zone.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!atLimit()) zone.classList.add("dragging");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("dragging"));
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    zone.classList.remove("dragging");
    if (e.dataTransfer?.files.length) void accept(e.dataTransfer.files);
  });
  input.addEventListener("change", () => {
    if (input.files?.length) void accept(input.files);
    input.value = "";
  });
  // A page that goes away takes its uploads with it.
  window.addEventListener("pagehide", (e) => {
    if (e.persisted) return;
    for (const controller of uploads.values()) controller.abort();
  });

  const renderRejected = () => {
    const list = $<HTMLElement>("[data-rejected]");
    list.replaceChildren(...rejected.map((r) => h("li", null, `Skipped: ${r}`)));
    list.hidden = rejected.length === 0;
  };

  /** Upload a set of files, honouring the per-quote model limit at call time. */
  const startUploads = async (files: File[]) => {
    if (files.length === 0) return;
    const remaining = data.maxModels - getState().models.length;
    if (remaining <= 0) {
      rejected = [...rejected, `Limit of ${data.maxModels} models reached`];
      renderRejected();
      return;
    }
    const toUpload = files.slice(0, remaining);
    if (files.length > toUpload.length) {
      rejected = [...rejected, `Only ${remaining} more file(s) can be added`];
      renderRejected();
    }
    const tagged = toUpload.map((file) => ({ file, key: clientUid() }));
    for (const { file, key } of tagged) addUploading(key, file.name, file.size);

    // Bounded concurrency, so a bulk drop doesn't open dozens of uploads.
    const queue = [...tagged];
    const worker = async () => {
      while (queue.length) {
        const { file, key } = queue.shift()!;
        const controller = new AbortController();
        uploads.set(key, controller);
        try {
          const accepted = await uploadModel(file, (frac) => setProgress(key, frac), controller.signal);
          markQueued(key, accepted.ticket, accepted.position);
        } catch (err) {
          const message = err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : "Upload failed";
          markError(key, message);
        } finally {
          uploads.delete(key);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, worker));
  };

  const accept = async (fileList: FileList | File[]) => {
    const ok: File[] = [];
    const bad: string[] = [];
    const maxBytes = data.maxUploadMb * 1024 * 1024;
    for (const f of Array.from(fileList)) {
      if (!hasAcceptedExtension(f.name)) bad.push(`${f.name}: unsupported format`);
      else if (f.size > maxBytes) bad.push(`${f.name}: larger than ${data.maxUploadMb} MB`);
      else ok.push(f);
    }
    rejected = bad;
    renderRejected();

    // A file already in the quote (by name + size) is likely an accidental
    // re-upload — hold it back and ask, rather than silently duplicating.
    // Errored rows don't count, so re-dropping a failed file just retries.
    const existing = getState().models.filter((m) => m.status !== "error");
    const fresh: File[] = [];
    for (const file of ok) {
      const match = existing.find((m) => m.fileName === file.name && m.sizeBytes === file.size);
      if (match) duplicates.push({ id: clientUid(), file, existingKey: match.key, name: file.name });
      else fresh.push(file);
    }
    renderDuplicates();
    await startUploads(fresh);
  };

  const dropDuplicate = (id: string) => {
    const index = duplicates.findIndex((d) => d.id === id);
    if (index !== -1) duplicates.splice(index, 1);
    renderDuplicates();
  };

  const renderDuplicates = () => {
    const box = $<HTMLElement>("[data-duplicates]");
    box.hidden = duplicates.length === 0;
    if (box.hidden) {
      box.replaceChildren();
      return;
    }
    box.replaceChildren(
      h(
        "div",
        { class: "dup-head" },
        iconEl("files", "icon dup-icon"),
        h(
          "div",
          { class: "dup-text" },
          h("p", { class: "dup-title" }, "Already in your quote"),
          h(
            "p",
            { class: "dup-body" },
            `${duplicates.length === 1 ? "This file is" : "These files are"} already added. Need more than one unit? Increase the quantity instead — or add a separate copy if that's what you meant.`,
          ),
        ),
      ),
      h(
        "ul",
        { class: "dup-list" },
        duplicates.map((d) =>
          h(
            "li",
            { class: "dup-row" },
            h("span", { class: "dup-name", title: d.name }, d.name),
            h(
              "div",
              { class: "dup-actions" },
              h(
                "button",
                {
                  type: "button",
                  class: "btn-pill btn-xs",
                  onclick: () => {
                    const model = getState().models.find((m) => m.key === d.existingKey);
                    const current = model?.config.quantity ?? 1;
                    updateConfig(d.existingKey, { quantity: Math.min(current + 1, MAX_QUANTITY) });
                    dropDuplicate(d.id);
                  },
                },
                iconEl("plus", "icon-xs", 2.2),
                " Quantity",
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "btn-ghost btn-xs",
                  onclick: () => {
                    dropDuplicate(d.id);
                    void startUploads([d.file]);
                  },
                },
                "Add copy",
              ),
              h("button", { type: "button", class: "dup-dismiss", "aria-label": `Dismiss ${d.name}`, onclick: () => dropDuplicate(d.id) }, iconEl("x", "icon-sm")),
            ),
          ),
        ),
      ),
    );
  };

  const renderZone = (s: QuoteState) => {
    const full = s.models.length >= data.maxModels;
    zone.classList.toggle("at-limit", full);
    attr(zone, "aria-disabled", full ? "true" : "false");
    text($("[data-zone-title]"), full ? "Model limit reached" : "Drop your models here");
    text($("[data-zone-hint]"), full ? `You can attach up to ${data.maxModels} files per quote.` : "or click to browse — STL, 3MF, OBJ, AMF");
    $<HTMLElement>("[data-zone-button]").hidden = full;
    if (full) zone.classList.remove("dragging");
  };

  // ------------------------------------------------- saved-session banner
  // Server-side models this tab isn't showing (another tab, or storage
  // cleared). Offer to reload them into the quote or clear the queue.
  const banner = $<HTMLElement>("[data-session-banner]");
  let serverModels: UploadedModelDto[] = [];
  let clearing = false;
  const hydratedIds = new Set(getState().models.filter((m) => m.status === "ready").map((m) => m.server?.id));

  const refreshServerModels = async (prune: boolean) => {
    const list = await listSessionModels();
    serverModels = list ?? [];
    if (list && prune) {
      // A saved model the server no longer holds for this session (expired,
      // removed, or already quoted) can't be sliced or ordered: drop it.
      const live = new Set(list.map((m) => m.id));
      for (const m of getState().models) {
        if (m.status === "ready" && m.server && hydratedIds.has(m.server.id) && !live.has(m.server.id)) remove(m.key);
      }
    }
    renderBanner(getState());
  };

  const renderBanner = (s: QuoteState) => {
    const visible = new Set(s.models.map((m) => m.server?.id).filter((id): id is string => !!id));
    const queued = serverModels.filter((m) => !visible.has(m.id));
    banner.hidden = queued.length === 0;
    if (banner.hidden) return;
    const n = queued.length;
    $<HTMLElement>("[data-banner-count]").textContent = String(n);
    text($("[data-banner-noun]"), n === 1 ? "uploaded model" : "uploaded models");
    text($("[data-banner-pronoun]"), n === 1 ? "it" : "them");
    const reload = $<HTMLButtonElement>("[data-banner-reload]");
    const clearBtn = $<HTMLButtonElement>("[data-banner-clear]");
    reload.disabled = clearBtn.disabled = clearing;
    busyFace(clearBtn, clearing);
  };
  $<HTMLButtonElement>("[data-banner-reload]").addEventListener("click", () => {
    const visible = new Set(getState().models.map((m) => m.server?.id));
    restoreModels(serverModels.filter((m) => !visible.has(m.id)));
  });
  $<HTMLButtonElement>("[data-banner-clear]").addEventListener("click", async () => {
    clearing = true;
    renderBanner(getState());
    try {
      // Preserve every model still on screen (read at click time). Without
      // this the server would delete active unattached uploads too, stranding
      // the current quote.
      const keep = getState().models.map((m) => m.server?.id).filter((id): id is string => !!id);
      await clearSessionModels(keep);
      await refreshServerModels(false);
    } catch {
      // The banner stays; the customer can try again.
    } finally {
      clearing = false;
      renderBanner(getState());
    }
  });
  void refreshServerModels(true);

  // ------------------------------------------------------ list + clearing
  const listSection = $<HTMLElement>("[data-models]");
  const list = $<HTMLUListElement>("[data-model-list]");
  const cards = new Map<string, ModelCard>();
  let confirming = false;
  const clearIdle = $<HTMLButtonElement>("[data-clear]");
  const clearConfirm = $<HTMLElement>("[data-clear-confirm]");
  const clearYes = $<HTMLButtonElement>("[data-clear-yes]");
  clearIdle.addEventListener("click", () => {
    confirming = true;
    renderClear(getState());
    clearYes.focus();
  });
  $<HTMLButtonElement>("[data-clear-cancel]").addEventListener("click", () => {
    confirming = false;
    renderClear(getState());
    clearIdle.focus();
  });
  clearYes.addEventListener("click", () => {
    const s = getState();
    if (s.models.some((m) => isIngestPending(m.status))) return;
    // Best-effort: cleared uploads shouldn't linger until the retention window.
    for (const m of s.models) if (m.status === "ready" && m.server) void deleteModel(m.server.id).catch(() => {});
    confirming = false;
    clear();
    zone.focus();
  });

  const renderClear = (s: QuoteState) => {
    const pending = s.models.some((m) => isIngestPending(m.status));
    clearIdle.hidden = confirming;
    clearConfirm.hidden = !confirming;
    clearIdle.disabled = pending;
    clearYes.disabled = pending;
    attr(clearIdle, "title", pending ? "Available after model checking finishes" : null);
    attr(clearIdle, "aria-label", pending ? "Clear quote unavailable while models are processing" : null);
  };

  const renderList = (s: QuoteState) => {
    listSection.hidden = s.models.length === 0;
    if (s.models.length === 0) confirming = false;
    text($("[data-model-count]"), `${s.models.length} ${s.models.length === 1 ? "model" : "models"}`);
    const keys = new Set(s.models.map((m) => m.key));
    for (const [key, card] of cards) {
      if (!keys.has(key)) {
        // Keep focus on the page when the focused card goes away.
        if (card.el.contains(document.activeElement)) zone.focus();
        card.dispose();
        card.el.remove();
        cards.delete(key);
      }
    }
    let before: Element | null = list.firstElementChild;
    for (const m of s.models) {
      let card = cards.get(m.key);
      if (!card) {
        card = modelCard(m, catalog);
        cards.set(m.key, card);
      }
      card.update(m, s);
      if (card.el !== before) list.insertBefore(card.el, before);
      else before = before.nextElementSibling;
      before = card.el.nextElementSibling;
    }
    renderClear(s);
  };

  // ------------------------------------------------------------- shipping
  const shipping = data.shipping ? shippingEstimate(root, catalog) : null;

  // ---------------------------------------------------------- summary bar
  const bar = $<HTMLElement>("[data-summary]");
  const metric = (name: string) => {
    const host = $<HTMLElement>(`[data-metric="${name}"]`);
    const value = new RollingValue("—");
    host.replaceChildren(value.el);
    return value;
  };
  const metrics = {
    models: metric("models"),
    grams: metric("grams"),
    time: metric("time"),
    ready: metric("ready"),
    total: metric("total"),
  };
  const statusIngest = $<HTMLElement>("[data-sum-ingest]");
  const statusSlicing = $<HTMLElement>("[data-sum-slicing]");
  const statusFailed = $<HTMLElement>("[data-sum-failed]");
  const continueLink = $<HTMLAnchorElement>("[data-continue]");
  const continueOff = $<HTMLButtonElement>("[data-continue-off]");

  const renderSummary = (s: QuoteState) => {
    const readyModels = s.models.filter((m) => m.status === "ready");
    bar.hidden = readyModels.length === 0;
    if (bar.hidden) return;
    const { breakdown, ingesting, pending, failed, priced, completion } = computePricing(s.models, s.slices, catalog.pricing);
    const canContinue = !!breakdown && ingesting === 0 && pending === 0;
    metrics.models.set(String(priced || readyModels.length));
    metrics.grams.set(breakdown ? formatGrams(breakdown.totals.grams) : "—");
    metrics.time.set(breakdown ? formatDuration(breakdown.totals.printSeconds) : "—");
    metrics.ready.set(completion ? dateFmt.format(completion) : "—");
    metrics.total.set(breakdown ? formatTotal(withTax(breakdown.totalPaise, 0, catalog.tax).grandTotalPaise) : "—");

    statusIngest.hidden = ingesting === 0;
    text(statusIngest.lastElementChild!, `${ingesting} ${ingesting === 1 ? "model" : "models"} being checked…`);
    statusSlicing.hidden = !(ingesting === 0 && pending > 0);
    text(statusSlicing.lastElementChild!, `${pending} slicing…`);
    statusFailed.hidden = !(failed > 0 && pending === 0);
    text(statusFailed, `${failed} failed`);

    const hadFocus = document.activeElement === continueLink;
    continueLink.hidden = !canContinue;
    continueOff.hidden = canContinue;
    if (hadFocus && !canContinue) continueOff.focus();
  };

  // ----------------------------------------------------------------- run
  const render = () => {
    const s = getState();
    renderZone(s);
    renderList(s);
    renderBanner(s);
    shipping?.render(s);
    renderSummary(s);
  };
  // Render once per task, however many store writes a step makes.
  let scheduled = false;
  subscribe(() => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render();
    });
  });
  render();

  // Back/forward cache: another page (checkout) may have changed the saved
  // quote while this one was frozen. Pick that up.
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    stopSync();
    hydrate();
    stopSync = startSync();
  });
}

function busyFace(button: HTMLButtonElement, busy: boolean) {
  const idle = button.querySelector<HTMLElement>("[data-idle]");
  const working = button.querySelector<HTMLElement>("[data-busy]");
  if (idle) idle.hidden = busy;
  if (working) working.hidden = !busy;
}

/** Delivery-pincode shipping estimator. Entirely optional: nothing downstream
 *  requires a pincode, the quote total never includes shipping, and Continue
 *  is not gated on it. Appears once a quote is priced; the server rebuilds the
 *  parcel weight + declared value from the session's sliced models (the
 *  client only names which models). */
function shippingEstimate(root: HTMLElement, catalog: QuotePageData["catalog"]) {
  const box = root.querySelector<HTMLElement>("[data-shipping]")!;
  const form = box.querySelector<HTMLFormElement>("form")!;
  const input = box.querySelector<HTMLInputElement>("[data-pincode]")!;
  const submit = box.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const result = box.querySelector<HTMLElement>("[data-ship-result]")!;
  const error = box.querySelector<HTMLElement>("[data-ship-error]")!;

  type Estimate = { amountPaise: number; days: string | null; token: string };
  let status: "idle" | "loading" | "done" | "error" = "idle";
  let estimate: Estimate | null = null;
  // The (pincode + parcel) signature the shown result was fetched for. A
  // result is only shown while this still matches the live quote.
  let resultKey: string | null = null;
  let currentKey = "";
  let parcelKey = "";
  let items: { modelId: string; config: unknown }[] = [];

  const paint = () => {
    const valid = /^\d{6}$/.test(input.value);
    submit.disabled = !valid || status === "loading";
    busyFace(submit, status === "loading");
    const show = status === "done" && !!estimate && resultKey === currentKey;
    result.hidden = !show;
    if (show && estimate) {
      text(result.querySelector("[data-ship-amount]")!, formatPaise(estimate.amountPaise));
      const days = result.querySelector<HTMLElement>("[data-ship-days]")!;
      days.hidden = !estimate.days;
      if (estimate.days) text(days, `Delivery in ~${estimate.days} day${estimate.days === "1" ? "" : "s"}`);
    }
    error.hidden = status !== "error";
  };

  input.addEventListener("input", () => {
    const clean = input.value.replace(/\D/g, "").slice(0, 6);
    if (clean !== input.value) input.value = clean;
    // A changed pincode invalidates the previous lookup outright, including
    // the estimate carried to checkout.
    status = "idle";
    estimate = null;
    resultKey = null;
    setShipping(null);
    currentKey = `${input.value}:${parcelKey}`;
    paint();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pincode = input.value;
    if (!/^\d{6}$/.test(pincode)) return;
    const submittedKey = currentKey;
    const submittedParcel = parcelKey;
    status = "loading";
    paint();
    try {
      const res = await fetch("/api/shipping", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ deliveryPincode: pincode, items }),
      });
      // Discard a response the customer has moved on from: a stale amount
      // must never reach checkout.
      if (submittedKey !== currentKey) return;
      const body = (await res.json().catch(() => ({}))) as { estimate?: Estimate; error?: { message?: string } };
      if (!res.ok) {
        text(error, body.error?.message ?? "Couldn't estimate shipping. Please try again.");
        status = "error";
        setShipping(null);
        return;
      }
      estimate = body.estimate ?? null;
      resultKey = submittedKey;
      status = "done";
      setShipping(estimate ? { pincode, amountPaise: estimate.amountPaise, days: estimate.days, token: estimate.token, parcelKey: submittedParcel } : null);
    } catch {
      if (submittedKey !== currentKey) return;
      text(error, "Network error — please try again.");
      status = "error";
      setShipping(null);
    } finally {
      paint();
    }
  });

  return {
    render(s: QuoteState) {
      if (s.models.length === 0) {
        // The builder emptied: start the estimator afresh, as a remount would.
        input.value = "";
        status = "idle";
        estimate = null;
        resultKey = null;
      }
      const { breakdown, ingesting } = computePricing(s.models, s.slices, catalog.pricing);
      box.hidden = !breakdown || ingesting > 0;
      // Keyed by the parcel, not the exact quote: an edit that keeps the
      // courier slab and declared value keeps the estimate, as checkout does.
      parcelKey = breakdown ? shippingParcelKey(breakdown.totals.grams, breakdown.totalPaise) : "";
      currentKey = breakdown ? `${input.value}:${parcelKey}` : "";
      items = s.models
        .filter((m) => m.status === "ready" && m.server)
        .filter((m) => s.slices[sliceCacheKey(m.server!.id, settingsKey(m.config))]?.status === "done")
        .map((m) => ({ modelId: m.server!.id, config: m.config }));
      // A saved estimate for this pincode and parcel (e.g. after coming back
      // from checkout) is shown again.
      if (status === "idle" && s.shipping && s.shipping.parcelKey === parcelKey) {
        if (!input.value) input.value = s.shipping.pincode;
        if (input.value === s.shipping.pincode) {
          currentKey = `${input.value}:${parcelKey}`;
          estimate = { amountPaise: s.shipping.amountPaise, days: s.shipping.days, token: s.shipping.token };
          resultKey = currentKey;
          status = "done";
        }
      }
      paint();
    },
  };
}

