import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
import { closeDatabase, kv, useDatabase } from "@print/db";
import { useTestDatabase } from "@print/db/testing";
const __actual = [
  { ...(await import("@/lib/env")) } as typeof import("@/lib/env"),
  { ...(await import("@/lib/logger")) } as typeof import("@/lib/logger"),
] as const;

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/lib/env", async () => ({ ...__actual[0], ...(await (() => ({
  env: {
    telegramBotToken: "test-token",
    telegramChatId: "test-chat",
    telegramMessageThreadId: 42,
  },
}))()) }));

vi.mock("@/lib/logger", async () => ({ ...__actual[1], ...(await (() => ({
  logger: { info: mocks.info, warn: mocks.warn },
}))()) }));

let generation = 0;
async function sender() {
  // A fresh module per test: the sender keeps per-process state.
  return (await import(`@/lib/telegram?fresh=${++generation}`)) as typeof import("@/lib/telegram");
}

function sentText(call = 0): string {
  const request = mocks.fetch.mock.calls[call]?.[1] as RequestInit | undefined;
  const payload = JSON.parse(String(request?.body)) as { text: string };
  return payload.text;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-13T10:00:00Z"));
  useTestDatabase();
  mocks.fetch.mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("operator alerts", () => {
  it("sends the first alert promptly with the configured chat and thread", async () => {
    const { sendOperatorAlert } = await sender();

    await sendOperatorAlert("checkout_5xx", "Checkout failed before the order was created.");

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "https://api.telegram.org/bottest-token/sendMessage",
      expect.objectContaining({ method: "POST" }),
    );
    const request = mocks.fetch.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      chat_id: "test-chat",
      message_thread_id: 42,
      disable_web_page_preview: true,
    });
    expect(sentText()).toContain("Operator alert: checkout_5xx");
  });

  it("suppresses a same-kind storm and reports its count on the next send", async () => {
    const { sendOperatorAlert } = await sender();

    await sendOperatorAlert("quotation_pdf_failure", "PDF generation failed.");
    await Promise.all([
      sendOperatorAlert("quotation_pdf_failure", "PDF generation failed."),
      sendOperatorAlert("quotation_pdf_failure", "PDF generation failed."),
      sendOperatorAlert("quotation_pdf_failure", "PDF generation failed."),
    ]);

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(await kv.kvGet("operator-alert-suppressed:quotation_pdf_failure")).toBe("3");

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 1);
    await sendOperatorAlert("quotation_pdf_failure", "PDF generation failed again.");

    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(sentText(1)).toContain("3 similar alerts were suppressed");
  });

  it("rate-limits each alert kind independently", async () => {
    const { sendOperatorAlert } = await sender();

    await sendOperatorAlert("ingest_queue_depth", "The ingest queue is nearly full.");
    await sendOperatorAlert("shipping_daily_cap", "The shipping daily cap was reached.");

    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(sentText(0)).toContain("Operator alert: ingest_queue_depth");
    expect(sentText(1)).toContain("Operator alert: shipping_daily_cap");
  });

  it("falls back to a local cap when the database is unavailable", async () => {
    // A database without the schema: every shared-state query fails.
    closeDatabase();
    useDatabase(":memory:");
    const { sendOperatorAlert } = await sender();

    await Promise.all([
      sendOperatorAlert("worker_heartbeat", "Worker heartbeat has been missing for a minute."),
      sendOperatorAlert("worker_heartbeat", "Worker heartbeat is still missing."),
      sendOperatorAlert("worker_heartbeat", "Worker heartbeat is still missing."),
    ]);

    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 1);
    await sendOperatorAlert("worker_heartbeat", "Worker heartbeat is still missing.");

    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(sentText(1)).toContain("2 similar alerts were suppressed");
  });

  it("bounds alert text to Telegram's payload budget", async () => {
    const { sendOperatorAlert } = await sender();

    await sendOperatorAlert("shipping_daily_cap", "x".repeat(10_000));

    expect(sentText().length).toBeLessThanOrEqual(3900);
  });

  it("aborts a stalled Telegram request after five seconds", async () => {
    let signal: AbortSignal | undefined;
    mocks.fetch.mockImplementation(
      async (_url: string, init?: RequestInit): Promise<Response> => {
        signal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              const error = new Error("request aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        });
      },
    );
    const { sendOperatorAlert } = await sender();

    const sending = sendOperatorAlert("checkout_5xx", "Checkout failed.");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(sending).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
  });

  it("never rejects when Telegram fails", async () => {
    mocks.fetch.mockRejectedValue(new Error("network failure"));
    const { sendOperatorAlert } = await sender();

    await expect(
      sendOperatorAlert("checkout_5xx", "Checkout failed before the order was created."),
    ).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledWith(
      { errorType: "Error" },
      "telegram notification failed",
    );
  });
});
