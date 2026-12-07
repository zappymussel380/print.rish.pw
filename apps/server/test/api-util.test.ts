import { describe, expect, it } from "bun:test";
import { vi } from "@print/shared/test-vi";
const __actual = [
  { ...(await import("@/lib/security")) } as typeof import("@/lib/security"),
  { ...(await import("@/lib/session")) } as typeof import("@/lib/session"),
] as const;

vi.mock("@/lib/security", async () => ({ ...__actual[0], ...(await (() => ({
  assertSameOrigin: () => true,
  clientIp: () => "127.0.0.1",
  rateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }),
}))()) }));
vi.mock("@/lib/session", async () => ({ ...__actual[1], ...(await (() => ({ isAdmin: async () => false }))()) }));

const { readJsonBody, waitText } = await import("@/lib/api-util");

describe("bounded JSON bodies", () => {
  it("parses a valid body", async () => {
    const request = new Request("http://localhost/test", {
      method: "POST",
      body: JSON.stringify({ ok: true }),
    });
    const result = await readJsonBody(request as never, 1024);
    expect(result).toEqual({ ok: true, value: { ok: true } });
  });

  it("rejects an oversized chunked body without Content-Length", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{\"value\":\""));
        controller.enqueue(new TextEncoder().encode("x".repeat(100)));
        controller.enqueue(new TextEncoder().encode("\"}"));
        controller.close();
      },
    });
    const request = new Request("http://localhost/test", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const result = await readJsonBody(request as never, 32);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(413);
  });
});

describe("waitText", () => {
  it("says how long a rate-limited visitor waits", () => {
    expect(waitText(1)).toBe("1 second");
    expect(waitText(40)).toBe("40 seconds");
    expect(waitText(60)).toBe("1 minute");
    expect(waitText(61)).toBe("2 minutes");
    expect(waitText(600)).toBe("10 minutes");
  });
});
