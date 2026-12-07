import { db, json } from "./db";
import type { JsonValue } from "./schema";

/** Stored value of an AppSetting row, or null when the key was never saved. */
export async function getSetting(key: string): Promise<JsonValue | null> {
  const row = await db().selectFrom("AppSetting").select("value").where("key", "=", key).executeTakeFirst();
  return row ? row.value : null;
}

/** Several settings at once (backup export). */
export async function getSettings(keys: readonly string[]): Promise<{ key: string; value: JsonValue }[]> {
  if (keys.length === 0) return [];
  return db().selectFrom("AppSetting").select(["key", "value"]).where("key", "in", keys).execute();
}

/** Insert or replace a setting (Prisma's appSetting.upsert). */
export async function putSetting(key: string, value: unknown): Promise<void> {
  const now = new Date();
  await db()
    .insertInto("AppSetting")
    .values({ key, value: json(value), updatedAt: now })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: json(value), updatedAt: now }))
    .execute();
}

/** The AppSetting row (Prisma's findUnique shape), or null. */
export async function getSettingRow(key: string): Promise<{ key: string; value: JsonValue; updatedAt: Date } | null> {
  const row = await db().selectFrom("AppSetting").selectAll().where("key", "=", key).executeTakeFirst();
  return row ?? null;
}
