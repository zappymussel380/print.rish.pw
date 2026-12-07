/**
 * Expiring keys and scored sets in SQLite — the small subset of Redis the app
 * used (locks, counters, caches, sliding windows, reservations, heartbeat).
 *
 * Every reader ignores expired rows, so expiry is exact even though rows are
 * only physically removed by `sweepExpired()` (run periodically by the
 * worker). Compose several calls inside `transaction()` where Redis used a Lua
 * script or MULTI for atomicity.
 */
import type { ExpressionBuilder } from "kysely";
import { db, transaction } from "./db";
import type { DB } from "./schema";

/** Row is not expired at `now` (NULL expiry = never expires). */
function live(now: number) {
  return (eb: ExpressionBuilder<DB, "kv">) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]);
}
function liveMember(now: number) {
  return (eb: ExpressionBuilder<DB, "kv_zset">) => eb.or([eb("expiresAt", "is", null), eb("expiresAt", ">", now)]);
}

function expiry(ttlMs: number | undefined, now: number): number | null {
  return ttlMs === undefined ? null : now + Math.max(1, Math.ceil(ttlMs));
}

export async function kvGet(key: string, now = Date.now()): Promise<string | null> {
  const row = await db().selectFrom("kv").select("val").where("key", "=", key).where(live(now)).executeTakeFirst();
  return row ? row.val : null;
}

export async function kvExists(key: string, now = Date.now()): Promise<boolean> {
  return (await kvGet(key, now)) !== null;
}

/**
 * SET key val [PX ttl] [NX]. With `nx`, returns false (and changes nothing)
 * when a live value already exists; an expired value counts as absent.
 */
export async function kvSet(
  key: string,
  val: string,
  options: { ttlMs?: number; nx?: boolean } = {},
): Promise<boolean> {
  const now = Date.now();
  const expiresAt = expiry(options.ttlMs, now);
  if (!options.nx) {
    await db()
      .insertInto("kv")
      .values({ key, val, expiresAt })
      .onConflict((oc) => oc.column("key").doUpdateSet({ val, expiresAt }))
      .execute();
    return true;
  }
  const result = await db()
    .insertInto("kv")
    .values({ key, val, expiresAt })
    .onConflict((oc) =>
      oc
        .column("key")
        .doUpdateSet({ val, expiresAt })
        .where((eb) => eb.and([eb("kv.expiresAt", "is not", null), eb("kv.expiresAt", "<=", now)])),
    )
    .executeTakeFirst();
  return Number(result.numInsertedOrUpdatedRows ?? 0) === 1;
}

export async function kvDel(key: string): Promise<void> {
  await db().deleteFrom("kv").where("key", "=", key).execute();
}

/** Delete only if the live value still equals `val` (token-checked lock release). */
export async function kvDelIfEquals(key: string, val: string): Promise<boolean> {
  const result = await db().deleteFrom("kv").where("key", "=", key).where("val", "=", val).executeTakeFirst();
  return Number(result.numDeletedRows) === 1;
}

/** GETDEL. */
export async function kvGetDel(key: string): Promise<string | null> {
  return transaction(async () => {
    const value = await kvGet(key);
    if (value !== null) await kvDel(key);
    return value;
  });
}

/**
 * INCRBY on an integer value. A missing or expired key starts from 0. When
 * `ttlMs` is given the expiry is (re)set, like INCRBY followed by EXPIRE;
 * otherwise an existing expiry is kept. `ttlMsIfNew` sets an expiry only when
 * the key is created (INCR, then EXPIRE when the result is 1).
 */
export async function kvIncrBy(
  key: string,
  by: number,
  options: { ttlMs?: number; ttlMsIfNew?: number } = {},
): Promise<number> {
  return transaction(async (tx) => {
    const now = Date.now();
    const current = await tx
      .selectFrom("kv")
      .select(["val", "expiresAt"])
      .where("key", "=", key)
      .where(live(now))
      .executeTakeFirst();
    const next = (current ? Number.parseInt(current.val, 10) || 0 : 0) + by;
    const expiresAt =
      options.ttlMs !== undefined
        ? expiry(options.ttlMs, now)
        : !current && options.ttlMsIfNew !== undefined
          ? expiry(options.ttlMsIfNew, now)
          : (current?.expiresAt ?? null);
    await tx
      .insertInto("kv")
      .values({ key, val: String(next), expiresAt })
      .onConflict((oc) => oc.column("key").doUpdateSet({ val: String(next), expiresAt }))
      .execute();
    return next;
  });
}

// --------------------------------------------------------------- scored sets

export async function zAdd(key: string, member: string, score: number, ttlMs?: number): Promise<void> {
  const expiresAt = expiry(ttlMs, Date.now());
  await db()
    .insertInto("kv_zset")
    .values({ key, member, score, expiresAt })
    .onConflict((oc) => oc.columns(["key", "member"]).doUpdateSet({ score, expiresAt }))
    .execute();
}

export async function zRem(key: string, member: string): Promise<void> {
  await db().deleteFrom("kv_zset").where("key", "=", key).where("member", "=", member).execute();
}

/** ZREMRANGEBYSCORE key -inf maxScore (also drops members whose own expiry passed). */
export async function zRemUpTo(key: string, maxScore: number, now = Date.now()): Promise<void> {
  await db()
    .deleteFrom("kv_zset")
    .where("key", "=", key)
    .where((eb) => eb.or([eb("score", "<=", maxScore), eb.and([eb("expiresAt", "is not", null), eb("expiresAt", "<=", now)])]))
    .execute();
}

/** Live members in ascending score order. */
export async function zMembers(key: string, now = Date.now()): Promise<{ member: string; score: number }[]> {
  return db()
    .selectFrom("kv_zset")
    .select(["member", "score"])
    .where("key", "=", key)
    .where(liveMember(now))
    .orderBy("score", "asc")
    .orderBy("member", "asc")
    .execute();
}

export async function zCard(key: string, now = Date.now()): Promise<number> {
  const row = await db()
    .selectFrom("kv_zset")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("key", "=", key)
    .where(liveMember(now))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export async function zHas(key: string, member: string, now = Date.now()): Promise<boolean> {
  const row = await db()
    .selectFrom("kv_zset")
    .select("member")
    .where("key", "=", key)
    .where("member", "=", member)
    .where(liveMember(now))
    .executeTakeFirst();
  return row !== undefined;
}

/** Physically remove expired keys and members. */
export async function sweepExpired(now = Date.now()): Promise<void> {
  await db().deleteFrom("kv").where("expiresAt", "is not", null).where("expiresAt", "<=", now).execute();
  await db().deleteFrom("kv_zset").where("expiresAt", "is not", null).where("expiresAt", "<=", now).execute();
}
