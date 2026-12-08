import { all, get, insert, json, sql } from "./db";
import type { JsonValue } from "./schema";

/** Stored value of an AppSetting row, or null when the key was never saved. */
export function getSetting(key: string): JsonValue | null {
  return get<{ value: JsonValue }>(sql`SELECT "value" FROM "AppSetting" WHERE "key" = ${key}`)?.value ?? null;
}

/** Several settings at once (backup export). */
export function getSettings(keys: readonly string[]): { key: string; value: JsonValue }[] {
  if (keys.length === 0) return [];
  return all(sql`SELECT "key", "value" FROM "AppSetting" WHERE "key" IN ${sql.in(keys)}`);
}

/** Insert or replace a setting (Prisma's appSetting.upsert). */
export function putSetting(key: string, value: unknown): void {
  insert("AppSetting", { key, value: json(value), updatedAt: new Date() }, sql`ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value", "updatedAt" = excluded."updatedAt"`);
}

/** The AppSetting row (Prisma's findUnique shape), or null. */
export function getSettingRow(key: string): { key: string; value: JsonValue; updatedAt: Date } | null {
  return get<{ key: string; value: JsonValue; updatedAt: Date }>(sql`SELECT * FROM "AppSetting" WHERE "key" = ${key}`) ?? null;
}
