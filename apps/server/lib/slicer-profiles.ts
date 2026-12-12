import { randomUUID } from "node:crypto";
import { all, insert, json, run, sql, transaction, type SlicerProfileUpload } from "@print/db";
import {
  PROFILE_SLOTS,
  filamentPresetFacts,
  isProfileSlot,
  printerReady,
  materialName,
  slicerProfileJobId,
  slotInScope,
  slotLayerUm,
  slotMaterial,
  type CustomMaterialNames,
  type OrcaGenericFilament,
  type ProfileSlot,
} from "@print/shared";
import { getStoredCatalogAvailability } from "./catalog-availability";
import { advancedProfilesEnabled, getPrinterProfile, getPrinterSpec } from "./printer";
import { getSlicerProfileQueue } from "./queue";
import type { ParsedUpload } from "./slicer-profile-upload";

/** What the admin shows per preset slot: every slot in advanced mode (the
 *  Slicer profiles section), the shop's own materials' filament slots on any
 *  install (Your own materials). */
export interface SlicerProfileSlotState {
  slot: ProfileSlot;
  label: string;
  /** The live upload, or null while the slot uses the installed preset. */
  live: ({ presetName: string; originalName: string; testGrams: number | null; checkedAt: string | null } & PresetFacts) | null;
  testing: boolean;
  /** The profiles folder fills this slot: it takes no uploads here. */
  fromFolder: boolean;
  /** For a filament slot, what the upload being tested was made with — the
   *  owner's latest choice, shown ahead of what is still live. */
  pending: PresetFacts | null;
  /** Why the latest upload for this slot didn't go live, when it's newer than
   *  what is live. */
  lastError: string | null;
}

/** A filament preset's density and the OrcaSlicer generic it started from. */
export interface PresetFacts {
  densityGcm3?: number;
  startedFrom?: OrcaGenericFilament;
}

export interface SlicerProfileUploadState {
  batchId: string;
  /** "folder" for presets the profiles folder brought in at startup. */
  source: "upload" | "folder";
  originalName: string;
  createdAt: string;
  status: "testing" | "failed" | "live" | "replaced";
  error: string | null;
  presets: { presetName: string; slot: string | null; status: string; note: string | null }[];
}

export interface SlicerProfilesState {
  printer: {
    name: string;
    machine: string;
    bedMm: [number, number, number];
    nozzleMm: number;
    /** A real printer to quote with — not the generic stand-in (printerReady). */
    ready: boolean;
  };
  slots: SlicerProfileSlotState[];
  uploads: SlicerProfileUploadState[];
  busy: boolean;
}

export function slotTitle(slot: ProfileSlot, names?: CustomMaterialNames): string {
  const um = slotLayerUm(slot);
  if (um) return `Process · ${(um / 1000).toFixed(2)} mm layers`;
  const material = slotMaterial(slot);
  if (material) return `Filament · ${materialName(material, names)}`;
  return "Printer";
}

const RECENT_BATCHES = 8;

export async function getSlicerProfilesState(): Promise<SlicerProfilesState> {
  const advanced = advancedProfilesEnabled();
  const [printer, { customMaterials }, rows] = await Promise.all([
    getPrinterProfile(),
    getStoredCatalogAvailability(),
    all<Omit<SlicerProfileUpload, "raw" | "flattened" | "meta" | "sourceKey">>(
      sql`SELECT "id", "batchId", "slot", "originalName", "presetName", "status", "error", "testGrams", "createdAt", "checkedAt", "source"
          FROM "SlicerProfileUpload" WHERE "status" != 'RETIRED' ORDER BY "createdAt" DESC LIMIT 200`,
    ),
  ]);
  // Density and starting generic of the live and in-test filament presets —
  // read here, so the browser never gets the presets themselves.
  const factIds = rows
    .filter((r) => r.slot?.startsWith("filament:") && ["ACTIVE", "PENDING", "TESTING"].includes(r.status))
    .map((r) => r.id);
  const factRows =
    factIds.length === 0
      ? []
      : all<Pick<SlicerProfileUpload, "id" | "raw" | "flattened">>(
          sql`SELECT "id", "raw", "flattened" FROM "SlicerProfileUpload" WHERE "id" IN ${sql.in(factIds)}`,
        );
  const facts = new Map(factRows.map((r) => [r.id, filamentPresetFacts(r.raw, r.flattened)]));
  // Retired rows only matter for describing recent uploads that were replaced.
  const batchIds = [...new Set(rows.map((r) => r.batchId))].slice(0, RECENT_BATCHES);
  const batchRows = all<Pick<SlicerProfileUpload, "batchId" | "slot" | "originalName" | "presetName" | "status" | "error" | "createdAt" | "source">>(
    sql`SELECT "batchId", "slot", "originalName", "presetName", "status", "error", "createdAt", "source"
        FROM "SlicerProfileUpload" WHERE "batchId" IN ${sql.in(batchIds)} ORDER BY "createdAt" ASC`,
  );
  const folderSlots = slotsFromFolder(rows);

  const slots = PROFILE_SLOTS.filter((slot) => slotInScope(slot, advanced)).map((slot): SlicerProfileSlotState => {
    const live = rows.find((r) => r.slot === slot && r.status === "ACTIVE");
    // Rows come newest first: the latest attempt, if it failed after what's live.
    const latest = rows.find((r) => r.slot === slot && r.status !== "SKIPPED");
    const failedLater = latest?.status === "FAILED" && (!live || latest.createdAt > live.createdAt);
    const inTest = rows.find((r) => r.slot === slot && (r.status === "PENDING" || r.status === "TESTING"));
    return {
      slot,
      label: slotTitle(slot, customMaterials),
      lastError: failedLater ? latest.error : null,
      live: live
        ? {
            presetName: live.presetName,
            originalName: live.originalName,
            testGrams: live.testGrams,
            checkedAt: live.checkedAt?.toISOString() ?? null,
            ...facts.get(live.id),
          }
        : null,
      testing: inTest !== undefined,
      fromFolder: folderSlots.has(slot),
      pending: inTest ? (facts.get(inTest.id) ?? {}) : null,
    };
  });

  const uploads = batchIds.map((batchId): SlicerProfileUploadState => {
    const presets = batchRows.filter((r) => r.batchId === batchId);
    const first = presets[0]!;
    const statuses = new Set(presets.map((p) => p.status));
    const status =
      statuses.has("PENDING") || statuses.has("TESTING")
        ? "testing"
        : statuses.has("FAILED")
          ? "failed"
          : statuses.has("ACTIVE")
            ? "live"
            : "replaced";
    return {
      batchId,
      source: first.source === "folder" ? "folder" : "upload",
      originalName: first.originalName,
      createdAt: first.createdAt.toISOString(),
      status,
      error: presets.find((p) => p.status === "FAILED")?.error ?? null,
      presets: presets.map((p) => ({
        presetName: p.presetName,
        slot: p.slot,
        status: p.status,
        note: p.status === "SKIPPED" ? p.error : null,
      })),
    };
  });

  return {
    printer: {
      name: getPrinterSpec().name,
      machine: printer.machine,
      bedMm: printer.bedMm,
      nozzleMm: printer.nozzleMm,
      ready: printerReady(printer),
    },
    slots,
    uploads,
    busy: uploads.some((u) => u.status === "testing"),
  };
}

/** Slots the profiles folder fills: live from it, or being tested from it. */
function slotsFromFolder(rows: readonly { slot: string | null; status: string; source: string }[]): Set<string> {
  return new Set(
    rows.flatMap((r) =>
      r.source === "folder" && r.slot && ["ACTIVE", "PENDING", "TESTING"].includes(r.status) ? [r.slot] : [],
    ),
  );
}

/** The slots the profiles folder fills right now. Uploads to them are refused:
 *  the folder is the source of truth for what it holds. */
export async function folderManagedSlots(): Promise<Set<string>> {
  const rows = all<Pick<SlicerProfileUpload, "slot" | "status" | "source">>(
    sql`SELECT "slot", "status", "source" FROM "SlicerProfileUpload"
        WHERE "source" = 'folder' AND "status" IN ('ACTIVE', 'PENDING', 'TESTING')`,
  );
  return slotsFromFolder(rows);
}

/** Store an upload as one batch and queue its test slice. */
export async function queueProfileUpload(upload: ParsedUpload, originalName: string): Promise<void> {
  const batchId = randomUUID();
  if (upload.presets.length > 0) {
    transaction(() => {
      for (const preset of upload.presets) {
        insert("SlicerProfileUpload", {
          id: randomUUID(),
          batchId,
          slot: preset.slot,
          originalName,
          presetName: preset.name,
          raw: json(preset.raw),
          status: "PENDING",
        });
      }
    });
  }
  try {
    await getSlicerProfileQueue().add("test", { batchId }, { jobId: slicerProfileJobId(batchId) });
  } catch (error) {
    run(
      sql`UPDATE "SlicerProfileUpload" SET ${sql.set({ status: "FAILED", error: "The test slice couldn't be queued. Try again in a minute.", checkedAt: new Date() })}
          WHERE "batchId" = ${batchId}`,
    );
    throw error;
  }
}

/** Put a slot back on the installed preset. */
export async function revertToInstalled(slot: string): Promise<boolean> {
  if (!isProfileSlot(slot)) return false;
  run(sql`UPDATE "SlicerProfileUpload" SET "status" = 'RETIRED', "checkedAt" = ${new Date()} WHERE "slot" = ${slot} AND "status" = 'ACTIVE'`);
  return true;
}
