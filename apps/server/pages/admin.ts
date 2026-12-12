/**
 * The admin: the quotations dashboard and the settings pages, behind the admin
 * cookie. Each page renders its frame (nav, header, one folded tile per
 * editor) and hands its editors their data in a JSON block; the editors
 * themselves are ./client/admin/*. Served private/no-store and noindex by the
 * router like every /admin path.
 */
import { listQuotationsWithItems, type QuotationWithItems } from "@print/db";
import {
  estimateOrderProfitPaise,
  formatPaise,
  formatTaxRate,
  materialFamily,
  MATERIAL_IDS,
  toPricingInput,
  toPublicCatalog,
  type CostItem,
  type InternalCostBasis,
  type MaterialFamily,
  type MaterialId,
} from "@print/shared";
import { getReadyMaterials, getStoredCatalogAvailability } from "../lib/catalog-availability";
import { getFaqSettings, getGeneratedFaq } from "../lib/faq";
import { getMailConfig, toMailAdminView } from "../lib/mail-settings";
import { getMaterialHelper } from "../lib/material-helper";
import { getPricing } from "../lib/pricing-settings";
import { advancedProfilesEnabled, shopSetupGaps } from "../lib/printer";
import { getRecentPrints } from "../lib/recent-prints";
import { getRetention } from "../lib/retention-settings";
import { serverSettingsView } from "../lib/server-settings";
import { shouldOfferSetup } from "../lib/setup-wizard";
import { isAdmin } from "../lib/session";
import { getShippingConfig, toAdminView } from "../lib/shipping-settings";
import { getStoredSiteProfile } from "../lib/site-profile";
import { getSlicerProfilesState } from "../lib/slicer-profiles";
import { getTax } from "../lib/tax-settings";
import type { ClientEntry } from "./assets";
import { html, raw, type SafeHtml } from "./html";
import { icon } from "./icons";
import { renderPage } from "./layout";

export const ADMIN_SECTIONS = [
  { href: "/admin", label: "Home" },
  { href: "/admin/filament", label: "Filament" },
  { href: "/admin/site", label: "Site" },
  { href: "/admin/recent-prints", label: "Recent prints" },
  { href: "/admin/settings", label: "Settings" },
] as const;

type AdminPath = (typeof ADMIN_SECTIONS)[number]["href"];

const PAGES: Record<AdminPath | "/admin/setup", () => Promise<AdminView>> = {
  "/admin": dashboard,
  "/admin/filament": filament,
  "/admin/site": site,
  "/admin/recent-prints": recentPrints,
  "/admin/settings": settings,
  // The setup tour: not in the nav; a new shop is sent here first.
  "/admin/setup": setup,
};

interface AdminView {
  title: string;
  script: ClientEntry;
  body: SafeHtml;
}

export function isAdminPath(pathname: string): boolean {
  return pathname === "/admin" || (pathname.startsWith("/admin/") && pathname !== "/admin/login");
}

/** /admin and /admin/*: sign-in first (coming back here after), then the page. */
export async function adminPage(_request: Request, pathname: string): Promise<Response | null> {
  const path = pathname.length > 6 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!(await isAdmin())) {
    const target = path === "/admin" ? "/admin/login" : `/admin/login?next=${encodeURIComponent(path)}`;
    return new Response(null, { status: 307, headers: { Location: target } });
  }
  const page = PAGES[path as keyof typeof PAGES];
  if (!page) return null;
  // A new shop starts with the setup tour (once; it can be skipped).
  if (path !== "/admin/setup" && (await shouldOfferSetup())) {
    return new Response(null, { status: 307, headers: { Location: "/admin/setup" } });
  }
  const view = await page();
  const gaps = path === "/admin/setup" ? { printer: false, material: false } : await shopSetupGaps();
  return renderPage({
    pathname: path,
    title: view.title === "Admin" ? "Admin" : `${view.title} · Admin`,
    noindex: true,
    scripts: [view.script],
    body: html`<div class="admin">
  <p class="eyebrow">Admin</p>
  <div class="admin-bar mt-3">
    <nav aria-label="Admin" class="admin-nav">
      ${ADMIN_SECTIONS.map(
        (s) => html`<a href="${s.href}"${s.href === path ? raw(' aria-current="page"') : ""}>${s.label}</a>`,
      )}
    </nav>
    <button type="button" class="btn-ghost btn-sm admin-signout" data-sign-out>${icon("logOut", "icon-sm", 1.8)}<span class="sm-inline">Sign out</span></button>
  </div>
  ${setupBanner(gaps)}
  ${view.body}
</div>`,
  });
}

/** What still stands between the shop and its first quote, with the way there. */
function setupBanner(gaps: { printer: boolean; material: boolean }): SafeHtml | "" {
  if (!gaps.printer && !gaps.material) return "";
  return html`<p role="status" class="tile setup-banner mt-6"><span class="strong-650 accent">Not taking quotes yet.</span> ${
    gaps.printer
      ? "No printer is set up: pick yours from OrcaSlicer's list or upload your own preset in the "
      : "No material is on sale: upload an OrcaSlicer filament preset for one (none are built in) in the "
  }<a href="/admin/setup" class="underline">setup tour</a>${
    gaps.printer ? ", or put it in the profiles folder." : ", then switch the material on under Filament."
  }</p>`;
}

/** JSON inside <script type="application/json">: `<` is escaped so no string
 *  in it can close the element. */
export function adminData(data: unknown): SafeHtml {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return html`<script type="application/json" id="admin-data">${raw(json)}</script>`;
}

function header(title: string, lede: string): SafeHtml {
  return html`<div class="admin-head">
  <div class="min-w-0">
    <h1 class="section-title">${title}</h1>
    <p class="admin-lede">${lede}</p>
  </div>
</div>`;
}

/** One folded editor tile; its body is filled in by the page's client module. */
function editor(name: string, title: string, status: string, open = false): SafeHtml {
  return html`<details class="tile editor" data-editor="${name}"${open ? raw(" open") : ""}>
  <summary><span>${title}</span><span data-editor-status>${status}</span></summary>
  <div class="editor-body" data-editor-body></div>
</details>`;
}

// ------------------------------------------------------------------- home

export const STATUSES = ["PENDING", "QUOTED", "APPROVED", "PRINTING", "COMPLETED", "DELIVERED", "CANCELLED"] as const;
const TERMINAL = new Set<string>(["COMPLETED", "DELIVERED", "CANCELLED"]);
const statusLabel = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

// A fixed time zone: the server runs in UTC, the shop in India.
const rowDate = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "2-digit", timeZone: "Asia/Kolkata" });

/** Quantity-multiplied physical quantities per line, for the cost estimate. The
 *  colour picks the filament line (matte, glow, CF …) and so the spool cost. */
function orderCostItems(q: QuotationWithItems): CostItem[] {
  return q.items.map((item) => ({
    material: item.material as MaterialId,
    colour: item.colour,
    totalGrams: Number(item.unitGrams) * item.quantity,
    totalPrintSeconds: item.unitPrintSeconds * item.quantity,
  }));
}

export interface AdminStats {
  total: number;
  revenuePaise: number;
  profitPaise: number;
  aovPaise: number;
  printHours: number;
  filamentKg: number;
  familyGrams: Record<MaterialFamily, number>;
  statusCounts: Record<string, number>;
}

export function computeStats(quotations: QuotationWithItems[], costBasis: InternalCostBasis): AdminStats {
  const statusCounts: Record<string, number> = {};
  let revenuePaise = 0;
  let profitPaise = 0;
  let billable = 0;
  let printSeconds = 0;
  const familyGrams: Record<MaterialFamily, number> = { PLA: 0, PETG: 0, ABS: 0, ASA: 0, TPU: 0, Other: 0 };
  for (const q of quotations) {
    statusCounts[q.status] = (statusCounts[q.status] ?? 0) + 1;
    if (q.status === "CANCELLED") continue;
    // GST collected isn't the shop's revenue.
    revenuePaise += q.totalPaise - q.taxPaise;
    profitPaise += estimateOrderProfitPaise(q, orderCostItems(q), costBasis);
    billable += 1;
    for (const item of q.items) {
      printSeconds += item.unitPrintSeconds * item.quantity;
      // Split by family: the premium tiers are still PLA or PETG on the spool.
      familyGrams[materialFamily(item.material as MaterialId)] += Number(item.unitGrams) * item.quantity;
    }
  }
  return {
    total: quotations.length,
    revenuePaise,
    profitPaise,
    aovPaise: billable > 0 ? Math.round(revenuePaise / billable) : 0,
    printHours: printSeconds / 3600,
    filamentKg: Object.values(familyGrams).reduce((a, b) => a + b, 0) / 1000,
    familyGrams,
    statusCounts,
  };
}

// Bar shades per family, strongest first.
const FAMILY_SHADE: Record<MaterialFamily, string> = {
  PLA: "var(--accent)",
  PETG: "color-mix(in srgb, var(--accent) 45%, transparent)",
  ABS: "color-mix(in srgb, var(--accent) 70%, var(--text))",
  ASA: "color-mix(in srgb, var(--accent) 25%, transparent)",
  TPU: "color-mix(in srgb, var(--accent) 55%, var(--text))",
  // The shop's own materials, together.
  Other: "color-mix(in srgb, var(--text) 35%, transparent)",
};

function materialSplit(grams: Record<MaterialFamily, number>): SafeHtml {
  const total = Object.values(grams).reduce((a, b) => a + b, 0);
  // PLA and PETG always show; the rest only once something has been quoted in them.
  const families = (Object.keys(FAMILY_SHADE) as MaterialFamily[]).filter((f) => f === "PLA" || f === "PETG" || grams[f] > 0);
  return html`<div class="tile stat-card">
  <div class="split-head"><span>Material split</span><span>${families.map((f) => `${f} ${(grams[f] / 1000).toFixed(2)}kg`).join(" · ")}</span></div>
  <div class="split-bar">${
    total > 0
      ? families.map((f) => html`<div style="${`width:${((grams[f] / total) * 100).toFixed(3)}%;background:${FAMILY_SHADE[f]}`}"></div>`)
      : ""
  }</div>
</div>`;
}

const statCard = (label: string, value: string) =>
  html`<div class="tile stat-card"><p class="tile-label">${label}</p><p class="stat-card-value">${value}</p></div>`;

async function dashboard(): Promise<AdminView> {
  const [quotations, pricing] = await Promise.all([listQuotationsWithItems({ limit: 1000 }), getPricing()]);
  const stats = computeStats(quotations, pricing.costBasis);

  const rows = quotations.map((q) => {
    const terminal = TERMINAL.has(q.status);
    // Profit = what the customer pays for printing (setup fee included;
    // prepaid shipping excluded, it is the courier's) minus production cost,
    // recomputed from the stored grams/seconds at today's spool costs.
    const profit = estimateOrderProfitPaise(q, orderCostItems(q), pricing.costBasis);
    const search = [q.number, q.customerName, q.customerEmail, q.customerCity].join("\n").toLowerCase();
    return html`<tr data-row data-id="${q.id}" data-number="${q.number}" data-status="${q.status}" data-search="${search}">
  <td class="strong-600">${q.number}</td>
  <td class="muted">${rowDate.format(q.createdAt)}</td>
  <td><div class="strong-550">${q.customerName}</div><div class="text-xs faint">${q.customerCity} · ${q.customerEmail}</div></td>
  <td class="num muted">${q.items.length}</td>
  <td class="num strong-600">${formatPaise(q.totalPaise)}</td>
  <td class="num muted">${formatPaise(profit)}</td>
  <td><select class="input-base input-xs" aria-label="${`Status of ${q.number}`}" data-status-select>${STATUSES.map(
    (s) =>
      html`<option value="${s}"${s === q.status ? raw(" selected") : ""}${terminal && !TERMINAL.has(s) ? raw(" disabled") : ""}>${statusLabel(s)}</option>`,
  )}</select></td>
  <td><div class="row-actions">
    <a href="${`/api/quotations/${encodeURIComponent(q.number)}/pdf`}" target="_blank" rel="noopener noreferrer" class="row-action" aria-label="${`Open PDF for ${q.number}`}">${icon("externalLink", "icon-sm")}</a>
    <a href="${`/api/admin/quotations/${q.id}/zip`}" download class="row-action" aria-label="${`Download ZIP for ${q.number}`}">${icon("folderArchive", "icon-sm")}</a>
    <button type="button" class="row-action" data-regenerate aria-label="${`Regenerate PDF for ${q.number}`}">${icon("refresh", "icon-sm")}</button>
    <button type="button" class="row-action row-danger" data-delete aria-label="${`Delete ${q.number}`}">${icon("trash", "icon-sm")}</button>
  </div></td>
</tr>`;
  });

  const body = html`<div class="admin-head">
  <h1 class="section-title">Quotations</h1>
  <a href="/api/admin/quotations/export" download class="btn-ghost btn-sm">${icon("download", "icon-sm", 1.8)} Export CSV</a>
</div>
<div class="stat-grid mt-8">
  ${statCard("Quotations", String(stats.total))}
  ${statCard("Revenue", formatPaise(stats.revenuePaise))}
  ${statCard("Avg. order", formatPaise(stats.aovPaise))}
  ${statCard("Print hours", `${stats.printHours.toFixed(1)}h`)}
  ${statCard("Filament", `${stats.filamentKg.toFixed(2)} kg`)}
</div>
<div class="mt-3">${materialSplit(stats.familyGrams)}</div>
<p class="mt-3 text-xs faint">Lifetime · Revenue ${formatPaise(stats.revenuePaise)} · Profit <span class="strong-600 muted">${formatPaise(stats.profitPaise)}</span> (est., excluding shipping and GST)</p>
<div class="table-controls mt-8">
  <label class="search-field">${icon("search", "icon-sm")}<input type="search" class="input-base" placeholder="Search number, name, email, city…" aria-label="Search quotations" data-search></label>
  <select class="input-base input-auto" aria-label="Filter by status" data-filter>
    <option value="ALL">All statuses (${stats.total})</option>
    ${STATUSES.map((s) => html`<option value="${s}">${statusLabel(s)} (${stats.statusCounts[s] ?? 0})</option>`)}
  </select>
</div>
<div class="table-scroll mt-4">
  <table class="admin-table quotations-table">
    <thead><tr><th>Number</th><th>Date</th><th>Customer</th><th class="num">Models</th><th class="num">Total</th><th class="num">Profit</th><th>Status</th><th class="num">Actions</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <p class="table-empty" data-empty${rows.length > 0 ? raw(" hidden") : ""}>No quotations match your filters.</p>
</div>`;
  return { title: "Admin", script: "admin-dashboard", body };
}

// --------------------------------------------------------------- filament

async function filament(): Promise<AdminView> {
  const [pricing, stored, ready, slicerProfiles, helper] = await Promise.all([
    getPricing(),
    getStoredCatalogAvailability(),
    getReadyMaterials(),
    getSlicerProfilesState(),
    getMaterialHelper(),
  ]);
  // As saved, with what each of the shop's own materials still needs.
  const catalog = toPublicCatalog(stored, ready);
  const advanced = advancedProfilesEnabled();
  const sellPerGramPaise = Object.fromEntries(MATERIAL_IDS.map((m) => [m, pricing.catalog.materials[m].sellPerGramPaise]));
  const liveNeeds = helper.enabled
    ? Object.values(helper.builtIn).filter(Boolean).length + Object.values(helper.own).filter((n) => n?.enabled).length
    : 0;
  const body = html`${header(
    "Filament",
    "Materials and colours on sale, layer heights, the material helper, your own materials and their OrcaSlicer profiles, and the rates quotes are built from.",
  )}
${editor("catalog", "Catalog · materials & colours", "manage")}
${editor("helper", "Material helper · “Help me choose”", helper.enabled ? `${liveNeeds} need${liveNeeds === 1 ? "" : "s"}` : "off")}
${editor("custom-materials", "Your own materials · ABS-CF, PC, PA…", slicerProfiles.busy ? "testing…" : "edit")}
${editor("rates", "Rates · prices & costs", "edit")}
${editor(
  "slicer-profiles",
  advanced ? "Slicer profiles · your printer, processes & filaments" : "Slicer profiles · your filament presets",
  slicerProfiles.busy ? "testing…" : "edit",
)}
${adminData({
  catalog,
  sellPerGramPaise,
  helper,
  slicerProfiles,
  materialNames: stored.customMaterials,
  pricing: toPricingInput(pricing),
})}`;
  return { title: "Filament", script: "admin-filament", body };
}

// ------------------------------------------------------------------- site

async function site(): Promise<AdminView> {
  const [profile, stored, generated, faq] = await Promise.all([
    getStoredSiteProfile().catch(() => null),
    getStoredCatalogAvailability(),
    getGeneratedFaq(),
    getFaqSettings(),
  ]);
  const body = html`${header("Site", "Shop name, contact details, accent colour and the materials page, and the questions the FAQ answers.")}
${editor("site", "Site · name, contact, accent colour & materials page", "edit")}
${editor("faq", "FAQ · questions page", "edit")}
${adminData({ profile, materialNames: stored.customMaterials, generated, faq })}`;
  return { title: "Site", script: "admin-site", body };
}

// ---------------------------------------------------------- recent prints

async function recentPrints(): Promise<AdminView> {
  const [prints, stored] = await Promise.all([getRecentPrints(), getStoredCatalogAvailability()]);
  const body = html`${header("Recent prints", "Photos of finished work for the public Recent prints page.")}
${editor("showcase", "Recent prints · public showcase", `${prints.length} shown`, true)}
${adminData({ prints, materialNames: stored.customMaterials })}`;
  return { title: "Recent prints", script: "admin-prints", body };
}

// --------------------------------------------------------------- settings

async function settings(): Promise<AdminView> {
  const server = serverSettingsView();
  const [shipping, mail, tax, retention] = await Promise.all([
    getShippingConfig().then(toAdminView),
    getMailConfig().then(toMailAdminView),
    getTax(),
    getRetention(),
  ]);
  const body = html`${header(
    "Settings",
    "The shop's web address, reverse proxy and printer, courier estimates on the quote page, where contact-form messages go, GST on quotations, how long uploads and old quotations are kept, and backups of the whole shop.",
  )}
${editor("server", "Server · web address, reverse proxy & printer", server.editable ? "edit" : "environment")}
${editor("shipping", "Shipping · courier estimates", shipping.live ? "on" : "off")}
${editor("mail", "Email · contact form", mail.live ? "on" : "off")}
${editor("tax", "GST · added to quotations", tax.enabled ? formatTaxRate(tax.rateBp) : "off")}
${editor("retention", "File clean-up · uploads & old quotations", "edit")}
${editor("backup", "Backup & restore · settings, database, files", "file")}
${adminData({ server, shipping, mail, tax, retention: { settings: retention.settings, saved: retention.saved } })}`;
  return { title: "Settings", script: "admin-settings", body };
}

// ------------------------------------------------------------------ setup

/** The setup tour: the printer (from OrcaSlicer's list, or the owner's own
 *  presets), the filaments, then the shop's details. ./client/admin-setup.ts. */
async function setup(): Promise<AdminView> {
  const [slicerProfiles, profile] = await Promise.all([getSlicerProfilesState(), getStoredSiteProfile().catch(() => null)]);
  const body = html`<div class="setup-tour" data-setup></div>
${adminData({ slicerProfiles, advanced: advancedProfilesEnabled(), profile, server: serverSettingsView() })}`;
  return { title: "Set up your shop", script: "admin-setup", body };
}
