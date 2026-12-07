import { describe, expect, it } from "bun:test";
import { signJwt, verifyJwt } from "@/lib/jwt";

const key = new TextEncoder().encode("k".repeat(40));
const opts = { issuer: "print.rish.pw", audience: "admin" };

/** A token laid out exactly as `jose` 6 (the library used before Bun) issued
 *  them — header {"alg":"HS256"} alone, unpadded base64url, iss/aud/iat/exp —
 *  for {"role":"admin"}, expiring in 2099. Sessions issued before the switch
 *  must keep verifying. (Checked against jose itself when it was replaced.) */
const JOSE_TOKEN = await (async () => {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = enc({ alg: "HS256" });
  const body = enc({ role: "admin", iat: 1_800_000_000, iss: "print.rish.pw", aud: "admin", exp: 4_070_908_800 });
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${head}.${body}`))).toString("base64url");
  return `${head}.${body}.${sig}`;
})();

describe("HS256 tokens", () => {
  it("round-trips its own tokens", async () => {
    const token = await signJwt({ role: "admin" }, key, { ...opts, ttlSeconds: 60 });
    expect(token.split(".")[0]).toBe(Buffer.from('{"alg":"HS256"}').toString("base64url"));
    expect((await verifyJwt<{ role: string }>(token, key, opts))?.role).toBe("admin");
  });

  it("accepts a token in the format jose issued", async () => {
    expect((await verifyJwt<{ role: string }>(JOSE_TOKEN, key, opts))?.role).toBe("admin");
  });

  it("refuses wrong keys, audiences, issuers, tampering and alg none", async () => {
    const [h, b] = JOSE_TOKEN.split(".") as [string, string, string];
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${b}.`;
    const tampered = `${h}.${Buffer.from(JSON.stringify({ role: "admin", iss: "print.rish.pw", aud: "admin", exp: 4_170_908_800 })).toString("base64url")}.${JOSE_TOKEN.split(".")[2]}`;
    expect(await verifyJwt(JOSE_TOKEN, new TextEncoder().encode("x".repeat(40)), opts)).toBeNull();
    expect(await verifyJwt(JOSE_TOKEN, key, { ...opts, audience: "shipping-estimate" })).toBeNull();
    expect(await verifyJwt(JOSE_TOKEN, key, { ...opts, issuer: "elsewhere" })).toBeNull();
    expect(await verifyJwt(tampered, key, opts)).toBeNull();
    expect(await verifyJwt(none, key, opts)).toBeNull();
    expect(await verifyJwt("not.a.token", key, opts)).toBeNull();
  });

  it("refuses expired tokens", async () => {
    const token = await signJwt({ role: "admin" }, key, { ...opts, ttlSeconds: -1 });
    expect(await verifyJwt(token, key, opts)).toBeNull();
  });
});
