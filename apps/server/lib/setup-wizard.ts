import { get, getSettingRow, putSetting, sql } from "@print/db";

/**
 * The setup tour (admin → /admin/setup): a short first-run walk through the
 * printer, the filaments and the shop's details. Offered once, on the first
 * admin visit of a new shop — one that has never taken a quotation — and
 * always reachable from Filament → Slicer profiles.
 */

const KEY = "setupWizard";

export async function setupWizardDone(): Promise<boolean> {
  return getSettingRow(KEY) !== null;
}

/** Whether the dashboard should open the setup tour instead. */
export async function shouldOfferSetup(): Promise<boolean> {
  if (await setupWizardDone()) return false;
  // A shop already in business has set itself up some other way.
  return get(sql`SELECT 1 AS "x" FROM "Quotation" LIMIT 1`) === undefined;
}

export async function markSetupDone(): Promise<void> {
  putSetting(KEY, { doneAt: new Date().toISOString() });
}
