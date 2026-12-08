/**
 * Background work the quote builder runs per model, driven by the store the
 * way the React hooks (use-upload-sync, use-slice-sync) were driven by their
 * effect dependencies: each model has a "wanted" key, and work starts, or is
 * torn down, only when that key changes.
 *
 *  - Ingest: while a model has an ingest ticket, follow it to a terminal state.
 *  - Slicing: when a ready model's slice-relevant settings change, debounce,
 *    request a slice and poll it to completion, caching every result so prior
 *    settings reprice instantly. Colour and quantity are not in settingsKey,
 *    so changing them never re-slices.
 */
import { settingsKey } from "@print/shared";
import {
  dropSlice,
  getState,
  isIngestPending,
  markError,
  markProcessing,
  markQueued,
  markReadyMany,
  setSlice,
  sliceCacheKey,
  subscribe,
  type QuoteModel,
} from "./store";
import { pollSlice, requestSlice } from "./slice-client";
import { pollUpload, UploadClientError } from "./upload-client";

const POLL_MS = 1500;
const MAX_RETRY_MS = 15_000;
const DEBOUNCE_MS = 600;

interface Run {
  key: string;
  stop: () => void;
}

/** Start syncing; returns a function that stops every run. */
export function startSync(): () => void {
  const ingest = new Map<string, Run>();
  const slicing = new Map<string, Run>();
  let reconciling = false;
  let again = false;

  const reconcile = () => {
    // Teardown can write to the store (dropSlice), which calls back in here:
    // finish this pass, then run once more.
    if (reconciling) {
      again = true;
      return;
    }
    reconciling = true;
    try {
      do {
        again = false;
        const models = getState().models;
        const live = new Set(models.map((m) => m.key));
        for (const runs of [ingest, slicing]) {
          for (const [modelKey, run] of runs) {
            if (!live.has(modelKey)) {
              runs.delete(modelKey);
              run.stop();
            }
          }
        }
        for (const model of models) {
          step(ingest, model, ingestKey(model), () => followTicket(model.key, model.ticket!));
          step(slicing, model, sliceKey(model), () => driveSlice(model));
        }
      } while (again);
    } finally {
      reconciling = false;
    }
  };

  const unsubscribe = subscribe(reconcile);
  reconcile();
  return () => {
    unsubscribe();
    for (const run of [...ingest.values(), ...slicing.values()]) run.stop();
    ingest.clear();
    slicing.clear();
  };
}

/** Restart a model's run only when its wanted key changes. */
function step(runs: Map<string, Run>, model: QuoteModel, key: string, start: () => (() => void) | null): void {
  const current = runs.get(model.key);
  if (current?.key === key) return;
  if (current) {
    runs.delete(model.key);
    current.stop();
  }
  if (!key) return;
  runs.set(model.key, { key, stop: () => {} });
  const stop = start();
  const run = runs.get(model.key);
  if (run && run.key === key) run.stop = stop ?? (() => {});
}

function ingestKey(model: QuoteModel): string {
  const polling = !!model.ticket && isIngestPending(model.status) && model.status !== "uploading";
  return polling ? model.ticket! : "";
}

function sliceKey(model: QuoteModel): string {
  if (model.status !== "ready" || !model.server) return "";
  return sliceCacheKey(model.server.id, settingsKey(model.config));
}

/** Follow one accepted ingest ticket to a terminal state. Queue/worker state
 *  is server-authoritative; stopping only stops polling. */
function followTicket(key: string, ticket: string): () => void {
  const abort = new AbortController();
  void (async () => {
    let retryDelay = POLL_MS;
    while (!abort.signal.aborted) {
      try {
        const state = await pollUpload(ticket, abort.signal);
        retryDelay = POLL_MS;
        if (state.status === "queued") {
          markQueued(key, ticket, state.position, state.processorOnline);
        } else if (state.status === "processing") {
          markProcessing(key, ticket);
        } else if (state.status === "done") {
          markReadyMany(key, state.models, ticket);
          return;
        } else {
          markError(key, state.error.message, ticket);
          return;
        }
        await sleep(POLL_MS, abort.signal);
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof UploadClientError && !error.retryable) {
          markError(key, error.message, ticket);
          return;
        }
        const requested = error instanceof UploadClientError ? error.retryAfterMs : undefined;
        await sleep(requested ?? retryDelay, abort.signal).catch(() => undefined);
        retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2);
      }
    }
  })();
  return () => abort.abort();
}

/** Slice one model at its current settings (unless cached or in flight). */
function driveSlice(model: QuoteModel): (() => void) | null {
  const modelId = model.server!.id;
  const cacheKey = sliceCacheKey(modelId, settingsKey(model.config));
  const { material, layerHeightUm, infillPct, supports } = model.config;
  const settings = { material, layerHeightUm, infillPct, supports };

  // Already have (or are already fetching) this combination — do nothing.
  const current = getState().slices[cacheKey];
  if (current && current.status !== "failed") return null;

  const abort = new AbortController();
  let settled = false;

  const start = async () => {
    setSlice(cacheKey, { status: "queued", progress: { percent: 0, stage: "queued", message: "Waiting for a slicer" } });
    try {
      let dto = await requestSlice(modelId, settings, abort.signal);
      while (dto.status !== "done" && dto.status !== "failed") {
        if (!dto.sliceId) break;
        setSlice(cacheKey, { status: dto.status, sliceId: dto.sliceId, progress: dto.progress });
        await sleep(POLL_MS, abort.signal);
        dto = await pollSlice(dto.sliceId, abort.signal);
      }
      settled = true;
      if (dto.status === "done" && dto.result) {
        setSlice(cacheKey, { status: "done", sliceId: dto.sliceId, progress: dto.progress, result: dto.result });
      } else {
        setSlice(cacheKey, {
          status: "failed",
          progress: dto.progress,
          error: dto.error ?? { code: "SLICE_FAILED", message: "Slicing failed" },
        });
      }
    } catch (err) {
      if (abort.signal.aborted) return;
      settled = true;
      setSlice(cacheKey, {
        status: "failed",
        progress: { percent: 0, stage: "failed", message: "Connection lost" },
        error: { code: "NETWORK", message: err instanceof Error ? err.message : "Slice error" },
      });
    }
  };

  const debounce = setTimeout(() => void start(), DEBOUNCE_MS);
  return () => {
    clearTimeout(debounce);
    abort.abort();
    // A run torn down mid-flight would otherwise leave a "queued" entry that
    // the check above treats as in progress forever. Drop it, so coming back
    // to these settings asks again — the server hands back the same slice.
    if (!settled) dropSlice(cacheKey);
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timeout);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
