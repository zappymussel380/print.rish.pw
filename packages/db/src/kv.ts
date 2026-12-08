/**
 * Expiring keys and scored sets in SQLite — the small subset of Redis the app
 * used (locks, counters, caches, sliding windows, reservations, heartbeat).
 *
 * Every reader ignores expired rows, so expiry is exact even though rows are
 * only physically removed by `sweepExpired()` (run periodically by the
 * worker). Compose several calls inside `transaction()` where Redis used a Lua
 * script or MULTI for atomicity. All synchronous, so they can run inside one.
 */
import { all, get, insert, run, sql, transaction } from "./db";

/** Row is not expired at `now` (NULL expiry = never expires). */
const live = (now: number) => sql`("expiresAt" IS NULL OR "expiresAt" > ${now})`;

function expiry(ttlMs: number | undefined, now: number): number | null {
  return ttlMs === undefined ? null : now + Math.max(1, Math.ceil(ttlMs));
}

export function kvGet(key: string, now = Date.now()): string | null {
  return get<{ val: string }>(sql`SELECT "val" FROM "kv" WHERE "key" = ${key} AND ${live(now)}`)?.val ?? null;
}

export function kvExists(key: string, now = Date.now()): boolean {
  return kvGet(key, now) !== null;
}

/**
 * SET key val [PX ttl] [NX]. With `nx`, returns false (and changes nothing)
 * when a live value already exists; an expired value counts as absent.
 */
export function kvSet(key: string, val: string, options: { ttlMs?: number; nx?: boolean } = {}): boolean {
  const now = Date.now();
  const expiresAt = expiry(options.ttlMs, now);
  const upsert = sql`ON CONFLICT ("key") DO UPDATE SET "val" = excluded."val", "expiresAt" = excluded."expiresAt"`;
  if (!options.nx) {
    insert("kv", { key, val, expiresAt }, upsert);
    return true;
  }
  const { changes } = insert("kv", { key, val, expiresAt }, sql`${upsert} WHERE "kv"."expiresAt" IS NOT NULL AND "kv"."expiresAt" <= ${now}`);
  return changes === 1;
}

export function kvDel(key: string): void {
  run(sql`DELETE FROM "kv" WHERE "key" = ${key}`);
}

/** Delete only if the live value still equals `val` (token-checked lock release). */
export function kvDelIfEquals(key: string, val: string): boolean {
  return run(sql`DELETE FROM "kv" WHERE "key" = ${key} AND "val" = ${val}`).changes === 1;
}

/** GETDEL. */
export function kvGetDel(key: string): string | null {
  return transaction(() => {
    const value = kvGet(key);
    if (value !== null) kvDel(key);
    return value;
  });
}

/**
 * INCRBY on an integer value. A missing or expired key starts from 0. When
 * `ttlMs` is given the expiry is (re)set, like INCRBY followed by EXPIRE;
 * otherwise an existing expiry is kept. `ttlMsIfNew` sets an expiry only when
 * the key is created (INCR, then EXPIRE when the result is 1).
 */
export function kvIncrBy(key: string, by: number, options: { ttlMs?: number; ttlMsIfNew?: number } = {}): number {
  return transaction(() => {
    const now = Date.now();
    const current = get<{ val: string; expiresAt: number | null }>(
      sql`SELECT "val", "expiresAt" FROM "kv" WHERE "key" = ${key} AND ${live(now)}`,
    );
    const next = (current ? Number.parseInt(current.val, 10) || 0 : 0) + by;
    const expiresAt =
      options.ttlMs !== undefined
        ? expiry(options.ttlMs, now)
        : !current && options.ttlMsIfNew !== undefined
          ? expiry(options.ttlMsIfNew, now)
          : (current?.expiresAt ?? null);
    insert("kv", { key, val: String(next), expiresAt }, sql`ON CONFLICT ("key") DO UPDATE SET "val" = excluded."val", "expiresAt" = excluded."expiresAt"`);
    return next;
  });
}

// --------------------------------------------------------------- scored sets

export function zAdd(key: string, member: string, score: number, ttlMs?: number): void {
  const expiresAt = expiry(ttlMs, Date.now());
  insert("kv_zset", { key, member, score, expiresAt }, sql`ON CONFLICT ("key", "member") DO UPDATE SET "score" = excluded."score", "expiresAt" = excluded."expiresAt"`);
}

export function zRem(key: string, member: string): void {
  run(sql`DELETE FROM "kv_zset" WHERE "key" = ${key} AND "member" = ${member}`);
}

/** ZREMRANGEBYSCORE key -inf maxScore (also drops members whose own expiry passed). */
export function zRemUpTo(key: string, maxScore: number, now = Date.now()): void {
  run(sql`DELETE FROM "kv_zset" WHERE "key" = ${key} AND ("score" <= ${maxScore} OR ("expiresAt" IS NOT NULL AND "expiresAt" <= ${now}))`);
}

/** Live members in ascending score order. */
export function zMembers(key: string, now = Date.now()): { member: string; score: number }[] {
  return all(sql`SELECT "member", "score" FROM "kv_zset" WHERE "key" = ${key} AND ${live(now)} ORDER BY "score" ASC, "member" ASC`);
}

export function zCard(key: string, now = Date.now()): number {
  return Number(get<{ n: number }>(sql`SELECT count(*) AS "n" FROM "kv_zset" WHERE "key" = ${key} AND ${live(now)}`)?.n ?? 0);
}

export function zHas(key: string, member: string, now = Date.now()): boolean {
  return get(sql`SELECT 1 FROM "kv_zset" WHERE "key" = ${key} AND "member" = ${member} AND ${live(now)}`) !== undefined;
}

/** Physically remove expired keys and members. */
export function sweepExpired(now = Date.now()): void {
  run(sql`DELETE FROM "kv" WHERE "expiresAt" IS NOT NULL AND "expiresAt" <= ${now}`);
  run(sql`DELETE FROM "kv_zset" WHERE "expiresAt" IS NOT NULL AND "expiresAt" <= ${now}`);
}
