import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_MODEL_CONFIG, type UploadedModelDto } from "@print/shared";
import * as store from "../../client/quote/store";
import { startSync } from "../../client/quote/sync";

const ID = "22222222-2222-4222-8222-222222222222";
const server: UploadedModelDto = {
  id: ID,
  originalName: "part.stl",
  format: "stl",
  sizeBytes: 84,
  bboxMm: { x: 10, y: 10, z: 10 },
  volumeCm3: 1,
  fitsBed: true,
};
const realFetch = globalThis.fetch;
let requests: { infillPct: number }[] = [];
let stop = () => {};

beforeEach(() => {
  requests = [];
  store.setState({ models: [], slices: {}, shipping: null });
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { settings: { infillPct: number } };
    requests.push(body.settings);
    return Response.json({
      sliceId: `s-${requests.length}`,
      status: "done",
      progress: { percent: 100, stage: "done", message: "Done" },
      result: { filamentGrams: 3, printSeconds: 60 },
      error: null,
    });
  }) as typeof fetch;
});

afterEach(() => {
  stop();
  globalThis.fetch = realFetch;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 750));

describe("slice sync", () => {
  it("slices a ready model once per slice-relevant setting, reusing the cache", async () => {
    stop = startSync();
    store.restoreModels([server]);
    await settle();
    expect(requests).toHaveLength(1);
    expect(Object.values(store.getState().slices).map((s) => s.status)).toEqual(["done"]);

    // Colour and quantity don't change the slice.
    store.updateConfig(ID, { quantity: 3, colour: "pure-white" });
    await settle();
    expect(requests).toHaveLength(1);

    store.updateConfig(ID, { infillPct: DEFAULT_MODEL_CONFIG.infillPct + 10 });
    await settle();
    expect(requests.map((r) => r.infillPct)).toEqual([DEFAULT_MODEL_CONFIG.infillPct, DEFAULT_MODEL_CONFIG.infillPct + 10]);

    // Back to the first setting: priced from the cache, no request.
    store.updateConfig(ID, { infillPct: DEFAULT_MODEL_CONFIG.infillPct });
    await settle();
    expect(requests).toHaveLength(2);
  });

  it("drops an unfinished slice when settings change during the debounce", async () => {
    stop = startSync();
    store.restoreModels([server]);
    store.updateConfig(ID, { infillPct: DEFAULT_MODEL_CONFIG.infillPct + 5 });
    await settle();
    expect(requests.map((r) => r.infillPct)).toEqual([DEFAULT_MODEL_CONFIG.infillPct + 5]);
    expect(Object.keys(store.getState().slices)).toHaveLength(1);
  });
});
