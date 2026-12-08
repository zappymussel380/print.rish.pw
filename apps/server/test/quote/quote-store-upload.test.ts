import { beforeEach, describe, expect, it } from "bun:test";
import type { UploadedModelDto } from "@print/shared";
import * as store from "../../client/quote/store";

const TICKET = "11111111-1111-4111-8111-111111111111";

function model(id: string, originalName = `${id}.stl`): UploadedModelDto {
  return {
    id,
    originalName,
    format: "stl",
    sizeBytes: 84,
    bboxMm: { x: 10, y: 20, z: 30 },
    volumeCm3: 1,
    triangleCount: 1,
    fitsBed: true,
  };
}

beforeEach(() => {
  store.setState({ models: [], slices: {}, shipping: null });
});

describe("queued upload state", () => {
  it("moves through ticket-fenced queued and processing states", () => {
    store.addUploading("client-1", "part.stl", 84);
    store.markQueued("client-1", TICKET, 2);

    expect(store.getState().models[0]).toMatchObject({
      status: "queued",
      progress: 1,
      ticket: TICKET,
      modelsAhead: 2,
    });

    store.markProcessing("client-1", "wrong-ticket");
    expect(store.getState().models[0]!.status).toBe("queued");

    store.markProcessing("client-1", TICKET);
    expect(store.getState().models[0]).toMatchObject({
      status: "processing",
      ticket: TICKET,
    });

    // BullMQ can put a stalled active job back in the waiting list.
    store.markQueued("client-1", TICKET, 0, false);
    expect(store.getState().models[0]).toMatchObject({
      status: "queued",
      modelsAhead: 0,
      processorOnline: false,
    });
  });

  it("ignores stale terminal responses from another ticket", () => {
    store.addUploading("client-1", "part.stl", 84);
    store.markQueued("client-1", TICKET, 0);

    store.markError("client-1", "stale failure", "wrong-ticket");
    store.markReadyMany(
      "client-1",
      [model("22222222-2222-4222-8222-222222222222")],
      "wrong-ticket",
    );

    expect(store.getState().models).toHaveLength(1);
    expect(store.getState().models[0]!.status).toBe("queued");
  });

  it("replaces one ticket with every unique multi-plate model", () => {
    const first = model("22222222-2222-4222-8222-222222222222", "plate-1.stl");
    const second = model("33333333-3333-4333-8333-333333333333", "plate-2.stl");
    store.addUploading("client-1", "project.3mf", 512);
    store.markQueued("client-1", TICKET, 0);

    // A server-model refresh may win the race with the final ticket poll.
    store.restoreModels([first]);
    store.markReadyMany("client-1", [first, second], TICKET);

    const ready = store.getState().models;
    expect(ready).toHaveLength(2);
    expect(new Set(ready.map((entry) => entry.server?.id))).toEqual(
      new Set([first.id, second.id]),
    );
    expect(ready.every((entry) => entry.status === "ready" && !entry.ticket)).toBe(true);
  });

  it("invalidates a shipping estimate as soon as another upload starts", () => {
        store.setShipping({
      pincode: "781001",
      amountPaise: 10000,
      days: "2",
      token: "token",
      parcelKey: "0.5:100",
    });

    store.addUploading("client-1", "part.stl", 84);

    expect(store.getState().shipping).toBeNull();
  });
});

describe("saved quote", () => {
  function memory() {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
  }

  it("carries ready models, followed tickets, finished slices and shipping to the next page", async () => {
    const storage = memory();
    const stop = store.persist(storage);
    store.addUploading("transfer", "big.stl", 84);
    store.addUploading("client-1", "part.stl", 84);
    store.markQueued("client-1", TICKET, 0);
    store.restoreModels([model("22222222-2222-4222-8222-222222222222")]);
    store.setSlice("22222222-2222-4222-8222-222222222222::a", {
      status: "done",
      result: { filamentGrams: 3, printSeconds: 60 } as never,
    });
    store.setSlice("22222222-2222-4222-8222-222222222222::b", { status: "slicing" });
    store.setShipping({ pincode: "781001", amountPaise: 1, days: null, token: "t", parcelKey: "k" });
    await Promise.resolve();
    stop();

    store.setState({ models: [], slices: {}, shipping: null });
    store.hydrate(storage);
    const state = store.getState();
    // The in-flight transfer can't survive a page load; the queued ticket can.
    expect(state.models.map((m) => m.key)).toEqual(["client-1", "22222222-2222-4222-8222-222222222222"]);
    expect(Object.keys(state.slices)).toEqual(["22222222-2222-4222-8222-222222222222::a"]);
    expect(state.shipping?.token).toBe("t");
  });

  it("forgets the saved quote once it is cleared, and ignores junk", async () => {
    const storage = memory();
    const stop = store.persist(storage);
    store.restoreModels([model("22222222-2222-4222-8222-222222222222")]);
    await Promise.resolve();
    expect(storage.data.has(store.STORAGE_KEY)).toBe(true);
    store.clear();
    await Promise.resolve();
    expect(storage.data.has(store.STORAGE_KEY)).toBe(false);
    stop();

    storage.data.set(store.STORAGE_KEY, "{not json");
    store.hydrate(storage);
    expect(store.getState().models).toEqual([]);
    storage.data.set(store.STORAGE_KEY, JSON.stringify({ models: [{ nope: 1 }], slices: {}, shipping: null }));
    store.hydrate(storage);
    expect(store.getState().models).toEqual([]);
  });
});
