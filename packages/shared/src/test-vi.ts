/**
 * The vitest `vi` helpers this repo's tests use, on top of bun:test's own
 * `vi` (fn, spyOn, mock, timers). Import `vi` from here instead of bun:test.
 *
 * Differences from vitest worth knowing:
 *  - `vi.mock` is not hoisted. Mock before the dynamic `await import()` of the
 *    module under test; already-imported modules see mocks through live
 *    bindings, but values copied at import time do not change.
 *  - There is no `vi.importActual`: import the real module first
 *    (`const actual = { ...(await import("x")) }`) and spread it in the
 *    factory. Importing the mocked specifier inside its own factory deadlocks.
 *  - Run with `bun test --isolate` so one file's module mocks do not leak into
 *    the next.
 */
import { jest, vi as bunVi } from "bun:test";

const envSnapshot = new Map<string, string | undefined>();
const globalSnapshot = new Map<PropertyKey, PropertyDescriptor | undefined>();

/** Settle pending promise chains. Code under test may await a few hundred
 *  microtask hops (Kysely over SQLite) before it arms its next timer. */
function flushMicrotasks(rounds = 1000): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < rounds; i++) chain = chain.then(() => undefined);
  return chain;
}

export const vi = {
  fn: bunVi.fn,
  spyOn: bunVi.spyOn,
  mock: bunVi.mock,
  restoreAllMocks: bunVi.restoreAllMocks,
  resetAllMocks: bunVi.resetAllMocks,
  clearAllMocks: bunVi.clearAllMocks,
  useRealTimers: bunVi.useRealTimers,
  advanceTimersByTime: bunVi.advanceTimersByTime,
  advanceTimersToNextTimer: bunVi.advanceTimersToNextTimer,
  runOnlyPendingTimers: bunVi.runOnlyPendingTimers,
  runAllTimers: bunVi.runAllTimers,
  getTimerCount: bunVi.getTimerCount,
  clearAllTimers: bunVi.clearAllTimers,
  isFakeTimers: bunVi.isFakeTimers,

  /** vitest hoists the callback above imports; here it simply runs it. */
  hoisted<T>(factory: () => T): T {
    return factory();
  },

  useFakeTimers(options?: { now?: number | Date }): void {
    bunVi.useFakeTimers(options as never);
  },

  setSystemTime(time: number | Date): void {
    jest.setSystemTime(time);
  },

  /** Advance fake timers, letting promise callbacks queued by each timer run
   *  before the next one fires (vitest's async variant). */
  async advanceTimersByTimeAsync(ms: number): Promise<void> {
    let remaining = ms;
    await flushMicrotasks();
    while (remaining > 0) {
      const step = Math.min(remaining, 10);
      bunVi.advanceTimersByTime(step);
      remaining -= step;
      await flushMicrotasks(100);
    }
    await flushMicrotasks();
  },

  /** Flush pending promise callbacks (vitest's runAllTicks drains process.nextTick). */
  runAllTicks(): Promise<void> {
    return flushMicrotasks();
  },

  async waitFor<T>(callback: () => T | Promise<T>, options: { timeout?: number; interval?: number } | number = {}): Promise<T> {
    const { timeout = 1000, interval = 50 } = typeof options === "number" ? { timeout: options } : options;
    const deadline = Date.now() + timeout;
    let lastError: unknown;
    for (;;) {
      try {
        return await callback();
      } catch (error) {
        lastError = error;
      }
      if (Date.now() > deadline) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  },

  stubEnv(name: string, value: string | undefined): void {
    if (!envSnapshot.has(name)) envSnapshot.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  },

  unstubAllEnvs(): void {
    for (const [name, value] of envSnapshot) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    envSnapshot.clear();
  },

  stubGlobal(name: PropertyKey, value: unknown): void {
    if (!globalSnapshot.has(name)) globalSnapshot.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
  },

  unstubAllGlobals(): void {
    for (const [name, descriptor] of globalSnapshot) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<PropertyKey, unknown>)[name];
    }
    globalSnapshot.clear();
  },

  /** No module-cache reset exists in bun:test. Tests that relied on it
   *  re-import with a cache-busting query (see each such test). */
  resetModules(): void {},
};
