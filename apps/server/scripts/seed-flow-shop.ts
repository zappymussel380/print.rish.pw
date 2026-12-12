#!/usr/bin/env bun
/**
 * CI only: set up the disposable flow-test shop the way an owner would, so it
 * takes quotes. A new shop has no built-in presets and answers "Coming soon"
 * until it has a printer (PRINTER_SPEC_FILE, set by the workflow) and a
 * material on sale with its filament preset live. Refuses anything but a
 * disposable *integration*.sqlite outside /data.
 */
import { readFileSync } from "node:fs";
import { closeDatabase, putSetting, useDatabase } from "@print/db";
import { insertProfile } from "@print/db/testing";

const path = process.env.DATABASE_PATH ?? "";
if (!/(^|\/)[^/]*integration[^/]*\.sqlite$/.test(path) || path.startsWith("/data/")) {
  throw new Error("seed-flow-shop only seeds a disposable *integration*.sqlite DATABASE_PATH outside /data");
}
useDatabase(path);
const raw = JSON.parse(readFileSync(new URL("../../worker/test-fixtures/smoke-pla.json", import.meta.url), "utf8"));
await insertProfile({ slot: "filament:PLA", status: "ACTIVE", source: "upload", raw, meta: { presetName: "Smoke PLA" }, presetName: "Smoke PLA" });
await putSetting("catalogAvailability", { materials: { PLA: true } });
closeDatabase();
console.log("flow-test shop seeded: PLA live");
