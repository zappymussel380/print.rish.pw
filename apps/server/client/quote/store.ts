/**
 * The quote builder's state: models, the slice cache and the shipping estimate.
 * A tiny observable store with the actions the zustand store had.
 *
 * /quote and /quote/details are separate page loads now, so the state is kept
 * in sessionStorage (this tab only) and read back on the next page. What is
 * saved is what can be resumed: ready models, models whose ingest ticket is
 * still being followed, finished slices and the shipping estimate. A transfer
 * in progress cannot survive a page load and is not saved.
 */
import {
  DEFAULT_MODEL_CONFIG,
  type ModelConfig,
  type SliceJobStage,
  type SliceProgress,
  type SliceStats,
  type UploadedModelDto,
} from "@print/shared";

/** One row in the quote builder. A model starts life as an `uploading` entry
 *  keyed by a client-generated id, then gains its server record on success. */
export interface QuoteModel {
  /** Stable client key; equals the server id once uploaded. */
  key: string;
  fileName: string;
  sizeBytes: number;
  status: "uploading" | "queued" | "processing" | "ready" | "error";
  progress: number;
  /** Ingest ticket while inspection is queued/running. Never used as a path. */
  ticket?: string;
  /** Server-authoritative count of jobs ahead (zero means next). */
  modelsAhead?: number;
  processorOnline?: boolean;
  error?: string;
  server?: UploadedModelDto;
  config: ModelConfig;
}

/** Slice cache entry, keyed by `${modelId}::${settingsKey}`. Holds every
 *  settings combination a model has been sliced at this session, so toggling
 *  back to a prior setting reprices instantly. */
export interface SliceState {
  status: SliceJobStage;
  progress?: SliceProgress;
  sliceId?: string;
  result?: SliceStats;
  error?: { code: string; message: string };
}

export function sliceCacheKey(modelId: string, settingsKey: string): string {
  return `${modelId}::${settingsKey}`;
}

/** A shipping estimate the customer ran on the quote page, carried through to
 *  checkout. `parcelKey` (shippingParcelKey) ties it to the parcel it was
 *  priced for — the same test checkout's token check applies — so the client
 *  hides it exactly when the server would refuse it. `token` is the
 *  server-signed proof of the shown amount that checkout verifies before
 *  charging it — the amount/pincode/days here are for display only. */
export interface SavedShipping {
  pincode: string;
  amountPaise: number;
  days: string | null;
  token: string;
  parcelKey: string;
}

export interface QuoteState {
  models: QuoteModel[];
  slices: Record<string, SliceState>;
  shipping: SavedShipping | null;
}

const EMPTY: QuoteState = { models: [], slices: {}, shipping: null };
let state: QuoteState = EMPTY;
const listeners = new Set<(state: QuoteState) => void>();

export function getState(): QuoteState {
  return state;
}

/** Replace part of the state and notify subscribers (synchronously). */
export function setState(patch: Partial<QuoteState> | ((s: QuoteState) => Partial<QuoteState> | QuoteState)): void {
  const next = typeof patch === "function" ? patch(state) : patch;
  if (next === state) return;
  state = { ...state, ...next };
  for (const listener of [...listeners]) listener(state);
}

export function subscribe(listener: (state: QuoteState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isIngestPending(status: QuoteModel["status"]): boolean {
  return status === "uploading" || status === "queued" || status === "processing";
}

// ---------------------------------------------------------------- actions

export function addUploading(key: string, fileName: string, sizeBytes: number): void {
  setState((s) => ({
    models: [
      ...s.models,
      { key, fileName, sizeBytes, status: "uploading", progress: 0, config: { ...DEFAULT_MODEL_CONFIG } },
    ],
    shipping: null,
  }));
}

export function setProgress(key: string, progress: number): void {
  setState((s) => ({
    models: s.models.map((m) => (m.key === key && m.status === "uploading" ? { ...m, progress } : m)),
  }));
}

export function markQueued(key: string, ticket: string, position: number, processorOnline?: boolean): void {
  setState((s) => ({
    models: s.models.map((m) => {
      if (m.key !== key || !isIngestPending(m.status)) return m;
      // The first transition installs the ticket. Thereafter it is the fence
      // that prevents an older poll response from changing a reused row.
      if (m.status === "uploading" ? !!m.ticket : m.ticket !== ticket) return m;
      return {
        ...m,
        status: "queued",
        progress: 1,
        ticket,
        modelsAhead: Math.max(0, Math.floor(position)),
        processorOnline,
        error: undefined,
      };
    }),
  }));
}

export function markProcessing(key: string, ticket: string): void {
  setState((s) => ({
    models: s.models.map((m) =>
      m.key === key && m.ticket === ticket && isIngestPending(m.status)
        ? { ...m, status: "processing", modelsAhead: undefined, processorOnline: undefined, error: undefined }
        : m,
    ),
  }));
}

export function markReadyMany(key: string, servers: UploadedModelDto[], ticket: string): void {
  setState((s) => {
    if (servers.length === 0) return s;
    const index = s.models.findIndex((m) => m.key === key && m.ticket === ticket);
    if (index === -1) return s;

    const current = s.models[index]!;
    if (!isIngestPending(current.status)) return s;

    // A models refresh can race the final ticket poll. Keep each durable
    // server id once while still removing the now-obsolete placeholder.
    const existingIds = new Set(
      s.models
        .filter((_model, modelIndex) => modelIndex !== index)
        .map((model) => model.server?.id)
        .filter((id): id is string => !!id),
    );
    const ready: QuoteModel[] = [];
    for (const server of servers) {
      if (existingIds.has(server.id)) continue;
      existingIds.add(server.id);
      ready.push({
        key: server.id,
        fileName: server.originalName,
        sizeBytes: server.sizeBytes,
        status: "ready",
        progress: 1,
        server,
        config: { ...current.config, ...server.defaultConfig },
      });
    }
    const models = [...s.models];
    models.splice(index, 1, ...ready);
    return { models, shipping: null };
  });
}

export function markError(key: string, error: string, ticket?: string): void {
  setState((s) => ({
    models: s.models.map((m) => {
      if (m.key !== key || (ticket !== undefined && m.ticket !== ticket)) return m;
      if (ticket !== undefined && !isIngestPending(m.status)) return m;
      return { ...m, status: "error", ticket: undefined, modelsAhead: undefined, processorOnline: undefined, error };
    }),
  }));
}

export function updateConfig(key: string, patch: Partial<ModelConfig>): void {
  setState((s) => ({
    models: s.models.map((m) => (m.key === key ? { ...m, config: { ...m.config, ...filterUnlocked(m, patch) } } : m)),
  }));
}

export function restoreModels(models: UploadedModelDto[]): void {
  setState((s) => {
    const existing = new Set(s.models.map((m) => m.server?.id).filter((id): id is string => !!id));
    const restored: QuoteModel[] = models
      .filter((server) => !existing.has(server.id))
      .map((server) => ({
        key: server.id,
        fileName: server.originalName,
        sizeBytes: server.sizeBytes,
        status: "ready",
        progress: 1,
        server,
        config: { ...DEFAULT_MODEL_CONFIG, ...server.defaultConfig },
      }));
    if (restored.length === 0) return s;
    return { models: [...s.models, ...restored], shipping: null };
  });
}

export function remove(key: string): void {
  setState((s) => ({ models: s.models.filter((m) => m.key !== key) }));
}

export function clear(): void {
  setState({ models: [], slices: {}, shipping: null });
}

export function setSlice(cacheKey: string, slice: SliceState): void {
  setState((s) => ({ slices: { ...s.slices, [cacheKey]: slice } }));
}

export function dropSlice(cacheKey: string): void {
  setState((s) => {
    if (!(cacheKey in s.slices)) return s;
    const slices = { ...s.slices };
    delete slices[cacheKey];
    return { slices };
  });
}

export function setShipping(shipping: SavedShipping | null): void {
  setState({ shipping });
}

function filterUnlocked(model: QuoteModel, patch: Partial<ModelConfig>): Partial<ModelConfig> {
  const locked = model.server?.lockedConfig;
  if (!locked) return patch;
  const next = { ...patch };
  for (const key of Object.keys(locked) as (keyof ModelConfig)[]) delete next[key];
  return next;
}

// ------------------------------------------------------------ persistence

export const STORAGE_KEY = "print-quote-v1";

/** The part of the state worth carrying to the next page load. */
export function persistable(s: QuoteState): QuoteState {
  const models = s.models
    .filter((m) => m.status === "ready" || ((m.status === "queued" || m.status === "processing") && !!m.ticket))
    .map((m) => ({ ...m, progress: 1 }));
  const slices: Record<string, SliceState> = {};
  for (const [key, slice] of Object.entries(s.slices)) {
    if (slice.status === "done" && slice.result) slices[key] = slice;
  }
  return { models, slices, shipping: s.shipping };
}

function isState(value: unknown): value is QuoteState {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<QuoteState>;
  return (
    Array.isArray(v.models) &&
    v.models.every((m) => m && typeof m.key === "string" && typeof m.status === "string" && !!m.config) &&
    !!v.slices &&
    typeof v.slices === "object" &&
    (v.shipping === null || typeof v.shipping === "object")
  );
}

/** Replace the state with what this tab saved, if anything (no notification
 *  when nothing changes). */
export function hydrate(storage: Pick<Storage, "getItem"> | null = safeSession()): void {
  if (!storage) return;
  let saved: unknown = null;
  try {
    saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");
  } catch {
    saved = null;
  }
  setState(isState(saved) ? persistable(saved) : EMPTY);
}

/** Save the state after every change (once per task, however many changes). */
export function persist(storage: Pick<Storage, "setItem" | "removeItem"> | null = safeSession()): () => void {
  if (!storage) return () => {};
  let queued = false;
  return subscribe(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const saved = persistable(state);
      try {
        if (saved.models.length === 0 && !saved.shipping) storage.removeItem(STORAGE_KEY);
        else storage.setItem(STORAGE_KEY, JSON.stringify(saved));
      } catch {
        // Storage full or blocked: the quote still works on this page.
      }
    });
  });
}

function safeSession(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}
