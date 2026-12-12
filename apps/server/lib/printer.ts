import { readFileSync } from "node:fs";
import { cache } from "react";
import { all, sql } from "@print/db";
import { getCatalogAvailability } from "./catalog-availability";
import {
  FILAMENT_SLOTS,
  UNCONFIGURED_PRINTER_SPEC,
  applyActiveProfiles,
  parsePrinterSpec,
  printerReady,
  slotInScope,
  type PrinterProfileSpec,
} from "@print/shared";

let cached: PrinterProfileSpec | null = null;

/** The printer this shop quotes for as installed: the `printer.json` the
 *  image generated beside the worker's profiles (PRINTER_SPEC_FILE). Unset or
 *  unreadable: no printer is set up, and the shop takes no quotes. Read once
 *  per process; changing printer restarts the container.
 *  Its name is what customers see; for anything slicing depends on (build
 *  volume, cache keys) use getPrinterProfile. */
export function getPrinterSpec(): PrinterProfileSpec {
  if (cached) return cached;
  const file = process.env.PRINTER_SPEC_FILE;
  if (!file) return (cached = UNCONFIGURED_PRINTER_SPEC);
  try {
    cached = parsePrinterSpec(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    cached = UNCONFIGURED_PRINTER_SPEC;
  }
  return cached;
}

/** Advanced mode (self-host installer): the owner uploads OrcaSlicer presets. */
export function advancedProfilesEnabled(): boolean {
  return process.env.ADVANCED_PROFILES === "1";
}

/** The printer as slices see it: the installed one with the owner's live
 *  uploads applied — every slot in advanced mode, the shop's own materials'
 *  filament slots on any install (slotInScope): their build volume, the plates
 *  their filaments print on, and the upload revision in the id that every slice
 *  cache key carries. The worker derives the same from the same rows
 *  (activeProfileSet), so the two must filter alike. */
export const getPrinterProfile = cache(async (): Promise<PrinterProfileSpec> => {
  const base = getPrinterSpec();
  const advanced = advancedProfilesEnabled();
  const rows = all<{ id: string; slot: string | null; meta: unknown }>(
    sql`SELECT "id", "slot", "meta" FROM "SlicerProfileUpload" WHERE "status" = 'ACTIVE'
        ${advanced ? sql.empty : sql`AND "slot" IN ${sql.in([...FILAMENT_SLOTS])}`}`,
  );
  const live = rows.filter((r) => r.slot && slotInScope(r.slot, advanced));
  return applyActiveProfiles(base, live.map((r) => ({ ...r, slot: r.slot! })));
});

/** What still stands between the shop and its first quote: a printer (picked
 *  from OrcaSlicer's list, or the owner's own preset live), and a material on
 *  sale — none has a built-in preset, so one needs the owner's. */
export async function shopSetupGaps(): Promise<{ printer: boolean; material: boolean }> {
  const printer = printerReady(getPrinterSpec()) || printerReady(await getPrinterProfile().catch(() => getPrinterSpec()));
  const { materials } = await getCatalogAvailability();
  return { printer: !printer, material: !Object.values(materials).some(Boolean) };
}

/** Whether customers can upload and get quotes. */
export async function shopReady(): Promise<boolean> {
  const gaps = await shopSetupGaps();
  return !gaps.printer && !gaps.material;
}

export const SHOP_NOT_READY_MESSAGE = "This shop isn't taking quotes yet — it's still being set up.";
