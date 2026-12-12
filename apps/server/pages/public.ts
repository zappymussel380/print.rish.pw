/**
 * The public marketing pages, server-rendered.
 */
import {
  FILAMENT_MATRIX,
  FILAMENT_MATRIX_SOURCES,
  FILAMENT_PURPOSES,
  RATING_WORDS,
  formatPaise,
  formatTaxRate,
  isCustomMaterial,
  isMaterialEnabled,
  layerHeightLabel,
  listJoin,
  MATERIAL_GUIDE_ROWS,
  MATERIAL_IDS,
  materialFamily,
  materialName,
  materialsPageEntries,
  type CustomMaterialNames,
  type FilamentMatrixEntry,
  type FilamentRating,
  type MaterialId,
  type RecentPrint,
  type StockMaterialId,
} from "@print/shared";
import { HOMEPAGE_MODEL_SOURCES, MODEL_SOURCES } from "@print/shared/model-sources";
import { getCatalogAvailability, getStoredCatalogAvailability } from "../lib/catalog-availability";
import { getFaq } from "../lib/faq";
import { getMailConfig } from "../lib/mail-settings";
import { getPricing } from "../lib/pricing-settings";
import { getPrinterProfile, getPrinterSpec } from "../lib/printer";
import { getRecentPrints } from "../lib/recent-prints";
import { siteConfig } from "../lib/site-config";
import { getSiteProfile, profileWhatsappUrl } from "../lib/site-profile";
import { getTax } from "../lib/tax-settings";
import { html, type SafeHtml } from "./html";
import { icon, type IconName } from "./icons";
import { pageIntro, renderPage } from "./layout";

type Page = (request: Request, pathname: string) => Promise<Response>;

/* ---------------------------------------------------------------- shared */

/** The showcase grid; ./client/showcase.ts adds the full-size viewer. */
function recentPrintsGrid(prints: readonly RecentPrint[], materialNames?: CustomMaterialNames): SafeHtml {
  // The caption is the alt text: a gallery of decorative images with empty
  // alts would fail the WCAG 2.2 AA target held everywhere else.
  return html`<ul class="grid sm-cols-2 lg-cols-3" data-showcase>
${prints.map((print, index) => {
  const detail = `${materialName(print.material, materialNames)}${print.colour ? ` · ${print.colour}` : ""}`;
  return html`<li class="tile print-tile" data-index="${index}" data-id="${print.id}" data-caption="${print.caption}" data-detail="${detail}">
  <button type="button" class="print-open" aria-label="View ${print.caption} full size">
    <img src="/api/showcase/${print.id}/photo" alt="${print.caption}" width="800" height="600" loading="lazy" decoding="async">
  </button>
  <div class="print-caption"><p>${print.caption}</p><span class="chip">${detail}</span></div>
</li>`;
})}
</ul>`;
}

/* ------------------------------------------------------------------ home */

const STEPS = (printerName: string): { icon: IconName; title: string; body: string }[] => [
  {
    icon: "fileUp",
    title: "Upload your models",
    body: "Drag in STL, 3MF, OBJ or AMF files — as many as you like. Each model gets its own settings.",
  },
  {
    icon: "scanEye",
    title: "We actually slice them",
    body: `No guesswork: every file is sliced by OrcaSlicer with a real ${printerName} profile, so weight and time come from the printer's own toolpath.`,
  },
  {
    icon: "indianRupee",
    title: "Transparent quote, instantly",
    body: "Material, electricity and maintenance broken down per model. Change infill or material and watch the price update.",
  },
  {
    icon: "send",
    title: "Confirm on WhatsApp",
    body: "Happy with the number? Submit your details and continue the conversation on WhatsApp with your quotation PDF ready.",
  },
];

/** Enough to fill the grid without turning the homepage into the gallery. */
const HOMEPAGE_PRINT_COUNT = 6;

const home: Page = async (_request, pathname) => {
  const [allPrints, profile, availability, { catalog }] = await Promise.all([
    getRecentPrints(),
    getSiteProfile(),
    getCatalogAvailability(),
    getPricing(),
  ]);
  const recentPrints = allPrints.slice(0, HOMEPAGE_PRINT_COUNT);
  const offered = MATERIAL_IDS.filter((m) => availability.materials[m]);
  const nameOf = (m: MaterialId) => materialName(m, availability.customMaterials);
  // Stock tiers by family ("PLA", "PETG"); the shop's own materials by name.
  const families = [...new Set(offered.map((m) => (isCustomMaterial(m) ? nameOf(m) : materialFamily(m))))];
  // The headline rate is the cheapest material actually on sale.
  const cheapest = [...offered].sort(
    (a, b) => catalog.materials[a].sellPerGramPaise - catalog.materials[b].sellPerGramPaise,
  )[0];
  const colourCount = new Set(offered.flatMap((m) => availability.colours[m])).size;
  const printer = catalog.printers[catalog.defaultPrinterId]!;
  const layers =
    availability.layerHeights.length === 1
      ? `Every part at ${layerHeightLabel(availability.layerHeights[0]!)} layers`
      : `Layer heights of ${listJoin(availability.layerHeights.map((um) => (um / 1000).toFixed(2)))} mm`;

  const body = html`<div class="container">
<section class="hero">
  <p class="eyebrow">${profile.city ? `3D printing · ${profile.city}` : "3D printing"}</p>
  <h1 class="hero-title">Upload a model.<br><span>Know the price.</span></h1>
  <p class="lede lede-width mt-6">Instant quotations for FDM 3D printing${families.length > 0 ? ` in ${listJoin(families)}` : ""} —
    priced from real slicing data, not rough estimates. Setup fee ${formatPaise(catalog.setupFeePaise)}${
      cheapest ? `, ${nameOf(cheapest)} from ${formatPaise(catalog.materials[cheapest].sellPerGramPaise)}/g` : ""
    }.</p>
  <div class="hero-actions">
    <a href="/quote" class="btn-pill">Get an instant quote ${icon("arrowRight", "icon-sm")}</a>
    <a href="/pricing" class="btn-ghost">How pricing works</a>
  </div>
</section>

<div class="accent-divider" aria-hidden="true"></div>

<section class="home-section" aria-labelledby="how-title">
  <p class="eyebrow">How it works</p>
  <h2 id="how-title" class="section-title mt-3">From file to quote in under a minute</h2>
  <ol class="grid sm-cols-2 lg-cols-4 mt-10">
    ${STEPS(printer.name).map(
      (step, i) => html`<li class="tile tile-hover pad-5">
      <div class="card-head">${icon(step.icon)}<span class="step-num">0${i + 1}</span></div>
      <h3 class="card-title mt-4">${step.title}</h3>
      <p class="card-body mt-2">${step.body}</p>
    </li>`,
    )}
  </ol>
</section>

${
  recentPrints.length > 0
    ? html`<section class="home-section-tail" aria-labelledby="prints-title">
  <p class="eyebrow">Recent prints</p>
  <h2 id="prints-title" class="section-title mt-3">What comes off the plate</h2>
  <p class="lede lede-width mt-4">Real parts, photographed as they finished. Not renders.</p>
  <div class="mt-10">${recentPrintsGrid(recentPrints, availability.customMaterials)}</div>
  <div class="mt-8"><a href="/recent-prints" class="btn-ghost">See more recent prints</a></div>
</section>`
    : ""
}

<section class="home-section-tail" aria-labelledby="sources-title">
  <p class="eyebrow">No model yet?</p>
  <h2 id="sources-title" class="section-title mt-3">Thousands of free, ready-to-print models</h2>
  <p class="lede lede-width mt-4">You don’t need to design anything. Download a file from any of these libraries,
    upload it here, and you’ll have a price in under a minute.</p>
  <ul class="grid sm-cols-2 lg-cols-4 mt-10">
    ${HOMEPAGE_MODEL_SOURCES.map(
      (source) => html`<li><a href="${source.url}" target="_blank" rel="noopener noreferrer" class="tile tile-hover link-card pad-5">
      <div class="card-head"><h3 class="card-title">${source.name}</h3>${icon("externalLink", "icon-sm")}</div>
      <p class="card-body grow mt-2">${source.short}</p>
      <span class="chip mt-4">${source.cost}</span>
    </a></li>`,
    )}
  </ul>
  <div class="mt-8"><a href="/find-models" class="btn-ghost">More places to look, and what to check before you print</a></div>
</section>

<section class="kit-section" aria-labelledby="kit-title">
  <div class="tile kit">
    <div class="kit-row">
      <div>
        <p class="eyebrow">The kit</p>
        <h2 id="kit-title" class="kit-title">${printer.name} · ${printer.nozzleMm} mm nozzle</h2>
        <p class="kit-text">Up to ${printer.bedMm.join(" × ")} mm builds. ${layers}; infill from 10 to 60%; automatic supports when your part needs them.</p>
      </div>
      <div class="chips">
        ${offered.map((m) => html`<span class="chip chip-accent">${nameOf(m)} ${formatPaise(catalog.materials[m].sellPerGramPaise)}/g</span>`)}
        ${colourCount > 0 ? html`<span class="chip">${colourCount} colour${colourCount === 1 ? "" : "s"}</span>` : ""}
      </div>
    </div>
  </div>
</section>
</div>`;

  return renderPage({ pathname, body, scripts: recentPrints.length > 0 ? ["showcase"] : [] });
};

/* --------------------------------------------------------------- pricing */

const MATERIAL_BLURB: Record<StockMaterialId, string> = {
  PLA: "The everyday material — crisp detail, easy on the wallet.",
  PLA_AESTHETIC: "Silk, matte, metallic, starlight, glow-in-the-dark and wood finishes for display pieces.",
  PLA_CF: "Carbon-fibre-filled PLA — stiff, matte, and dimensionally stable.",
  PETG: "Tougher, heat-resistant parts for real-world use.",
  PETG_PREMIUM: "Translucent and glitter PETG, plus carbon-fibre PETG for rigid functional parts.",
  ABS: "Heat-tolerant and impact-tough, for functional parts near engines, lamps and electronics.",
  ASA: "ABS's weatherproof sibling — holds its colour and strength outdoors and in the sun.",
  TPU: "Flexible, rubber-like TPU for phone cases, gaskets, bumpers and grips.",
};

const pricing: Page = async (_request, pathname) => {
  const [{ catalog }, availability, tax, { brandName }] = await Promise.all([
    getPricing(),
    getCatalogAvailability(),
    getTax(),
    getSiteProfile(),
  ]);
  const { setupFeePaise, materials, electricityPerKwhPaise, maintenancePerGramPaise, printers } = catalog;
  const printer = printers[catalog.defaultPrinterId]!;
  const shownMaterials = MATERIAL_IDS.filter((m) => isMaterialEnabled(availability, m));
  const steps = [
    {
      t: "Your file is sliced for real",
      b: `The backend runs OrcaSlicer with a genuine ${printer.name} profile at your chosen layer height, infill and support settings. The slicer reports exactly how many grams of filament and minutes of print time your part needs.`,
    },
    {
      t: "Grams × rate + setup fee",
      b: `Your price is the slicer's filament weight multiplied by the per-gram rate for your material, times quantity, plus the one-time setup fee.${tax.enabled ? ` GST at ${formatTaxRate(tax.rateBp)} is added on top, on the printing, setup fee and any shipping, and shown on every quote.` : ""} Change a setting and the model is re-sliced — the price you see always matches real toolpaths.`,
    },
    {
      t: "The breakdown is honest",
      b: `We show you what the per-gram rate covers: filament cost, roughly ${formatPaise(electricityPerKwhPaise)}/kWh of electricity (the printer draws about ${printer.kwhPerHour} kWh per print-hour) and a ${formatPaise(maintenancePerGramPaise)}/g maintenance allocation for nozzles, plates and wear. These are informational — they're already inside the rate, never added on top.`,
    },
  ];

  const body = html`<div class="container page">
${pageIntro(
  "Pricing",
  "No mystery math",
  "Every quote is generated by actually slicing your model with the same profile the printer runs. You pay for the grams the slicer says your part needs — nothing hidden.",
)}
<section class="measure-3 mt-12" aria-labelledby="rates-title">
  <h2 id="rates-title" class="section-title">The rates</h2>
  <div class="grid sm-cols-3 mt-6">
    <div class="tile pad-5">
      <p class="eyebrow eyebrow-sm">Setup fee</p>
      <p class="rate-price">${formatPaise(setupFeePaise)}</p>
      <p class="text-sm muted mt-1">Once per order, however many files you upload.</p>
    </div>
    ${shownMaterials.map(
      (m) => html`<div class="tile pad-5">
      <p class="eyebrow eyebrow-sm">${materialName(m, availability.customMaterials)}</p>
      <p class="rate-price">${formatPaise(materials[m].sellPerGramPaise)}<span class="rate-unit"> / gram</span></p>
      <p class="text-sm muted mt-1">${isCustomMaterial(m) ? "Ask us about this material's properties." : MATERIAL_BLURB[m]}</p>
    </div>`,
    )}
  </div>
</section>

<section class="measure-3 mt-14" aria-labelledby="how-title">
  <h2 id="how-title" class="section-title">How a quote is built</h2>
  <ol class="stack mt-6">
    ${steps.map(
      (item, i) => html`<li class="tile pad-5"><div class="numbered">
      <span class="num">0${i + 1}</span>
      <div><h3 class="card-title">${item.t}</h3><p class="card-body mt-1h">${item.b}</p></div>
    </div></li>`,
    )}
  </ol>
</section>

<section class="measure-3 mt-14" aria-labelledby="phil-title">
  <h2 id="phil-title" class="section-title">Pricing philosophy</h2>
  <p class="lede mt-4">Quotes from this tool are estimates built on real slicing data, and they're the number we
    stand behind in the WhatsApp conversation that follows. If a part needs special handling —
    brittle overhangs, tight tolerances, post-processing — we'll say so before printing, not
    after. No surcharges appear that weren't discussed.</p>
  <a href="/quote" class="btn-pill mt-8">Try it with your model</a>
</section>
</div>`;

  return renderPage({
    pathname,
    title: "Pricing",
    description: `How ${brandName} quotations are calculated: real slicing data, per-gram rates, one transparent setup fee.`,
    body,
  });
};

/* ------------------------------------------------------------- materials */

/** One sequential hue (the shop's accent) mixed into the surface: more accent
 *  for a better rating, monotone in both themes and capped where the cell's
 *  text keeps its contrast. */
const tint = (r: FilamentRating) => `background: color-mix(in oklab, var(--accent) ${r * 11}%, var(--surface))`;
const pips = (r: FilamentRating) =>
  html`<span class="pips" aria-hidden="true">${[1, 2, 3, 4, 5].map((i) => html`<span class="${i <= r ? "pip pip-on" : "pip"}"></span>`)}</span>`;

/** Which filament for what: seven filaments against seven jobs, rated 1–5.
 *  The rating is the cell's word and pips (never colour alone); pointing at or
 *  focusing a cell shows the reason under the table (./client/site.ts). */
function filamentMatrix(): SafeHtml {
  const first = FILAMENT_MATRIX.at(-1)!;
  const heat = FILAMENT_PURPOSES.find((p) => p.key === "heat")!;
  const reason = (f: FilamentMatrixEntry, p: (typeof FILAMENT_PURPOSES)[number]) =>
    html`<span class="strong-650">${f.name} · ${p.label}: ${RATING_WORDS[f.ratings[p.key]]}.</span> <span class="muted">${f.notes[p.key]}</span> <span class="faint">Best for: ${f.bestFor}</span>`;
  return html`<section aria-labelledby="filament-matrix-title" class="matrix mt-12">
  <h2 id="filament-matrix-title" class="section-title matrix-title">Which filament for what?</h2>
  <p class="mt-2 text-sm muted matrix-lede">Seven common filaments, rated against each other for the jobs parts usually have to do. <span class="md-inline">Point at a rating to see why.</span> Grades and brands differ, so treat it as a guide and mention what the part is for when you quote.</p>
  <div class="matrix-key mt-4" aria-hidden="true">${([1, 3, 5] as const).map(
    (r) => html`<span class="matrix-key-item"><span class="matrix-chip" style="${tint(r)}">${pips(r)}</span>${RATING_WORDS[r]}</span>`,
  )}</div>
  <div class="matrix-wide mt-5">
    <div class="table-scroll">
      <table class="matrix-table">
        <caption class="sr-only">Filaments rated 1 (poor) to 5 (excellent) for each purpose</caption>
        <thead><tr>
          <th scope="col"><span class="eyebrow eyebrow-sm">Filament</span></th>
          ${FILAMENT_PURPOSES.map((p) => html`<th scope="col" title="${p.hint}">${p.label}</th>`)}
          <th scope="col">Heat deflection</th>
        </tr></thead>
        <tbody>${FILAMENT_MATRIX.map(
          (f) => html`<tr>
          <th scope="row"><span class="block strong-650">${f.name}</span><span class="block text-xs faint">${f.family}</span></th>
          ${FILAMENT_PURPOSES.map((p) => {
            const r = f.ratings[p.key];
            return html`<td tabindex="0" class="matrix-cell" style="${tint(r)}" aria-label="${`${f.name}, ${p.label}: ${r} of 5, ${RATING_WORDS[r]}. ${f.notes[p.key]}`}" data-matrix-cell data-reason="${reason(f, p).value}">${pips(r)}<span class="block text-xs strong-600 mt-1">${RATING_WORDS[r]}</span></td>`;
          })}
          <td class="text-xs muted num">${f.heatDeflection}</td>
        </tr>`,
        )}</tbody>
      </table>
    </div>
    <p class="tile matrix-reason mt-3" aria-live="polite" data-matrix-reason>${reason(first, heat)}</p>
  </div>
  <div class="matrix-cards mt-5">${FILAMENT_MATRIX.map(
    (f) => html`<article class="tile matrix-card">
    <h3 class="strong-650">${f.name}</h3>
    <p class="text-xs faint">${f.family} · heat deflection ${f.heatDeflection}</p>
    <dl class="matrix-dl mt-3">${FILAMENT_PURPOSES.map((p) => {
      const r = f.ratings[p.key];
      return html`<div><dt class="muted">${p.label}</dt><dd><span class="matrix-chip" style="${tint(r)}" aria-label="${`${r} of 5, ${RATING_WORDS[r]}`}">${pips(r)}<span class="text-xs strong-600">${RATING_WORDS[r]}</span></span><span class="block text-xs faint mt-0h">${f.notes[p.key]}</span></dd></div>`;
    })}</dl>
    <p class="mt-3 text-xs muted"><span class="strong-600">Best for:</span> ${f.bestFor}</p>
  </article>`,
  )}</div>
  <details class="mt-4 text-xs faint">
    <summary>Sources</summary>
    <ul class="matrix-sources mt-2">${FILAMENT_MATRIX_SOURCES.map((src) => html`<li><a href="${src.url}" class="underline" rel="noopener noreferrer">${src.label}</a></li>`)}</ul>
  </details>
</section>`;
}

/** "PLA or PETG", "PLA, PETG or ABS". */
function orJoin(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

const materials: Page = async (_request, pathname) => {
  const [{ materialsPage }, { customMaterials }, { catalog }] = await Promise.all([
    getSiteProfile(),
    getCatalogAvailability(),
    getPricing(),
  ]);
  // The shop chooses which materials this page compares (admin → Site).
  const shown = materialsPageEntries(materialsPage, customMaterials);
  const names = shown.map((m) => m.name);
  const printer = catalog.printers[catalog.defaultPrinterId]!.name;
  const pair = shown.length === 2;
  const tableWidth = pair || shown.length === 1 ? "measure-4" : "measure-6";

  const body = html`<div class="container page">
${pageIntro(
  "Materials",
  shown.length === 1 ? `About ${names[0]}` : `${orJoin(names)}?`,
  shown.length === 1
    ? `What ${names[0]} is good at on the ${printer}, and where it struggles.`
    : `${pair ? "Both" : "All of them"} print beautifully on the ${printer}. The right choice depends on where the part lives and what it has to survive.`,
)}

${filamentMatrix()}

<h2 class="section-title measure-4 mt-16 matrix-title">What we print with</h2>
<div class="measure-4 mt-10 guide-list-wrap">
  <div class="guide-list">
    ${MATERIAL_GUIDE_ROWS.map(
      (row) => html`<article class="guide-row">
      <h2>${row.label}</h2>
      <div class="guide-cols${pair ? " pair" : ""}">
        ${shown.map(
          (m) => html`<section><h3 class="chip chip-accent">${m.name}</h3><p class="card-body mt-2">${m.guide[row.key]}</p></section>`,
        )}
      </div>
    </article>`,
    )}
  </div>
</div>

<div class="${tableWidth} mt-12 guide-table-wrap">
  <table class="guide-table" style="min-width: ${Math.max(36, 11 + shown.length * 11.5)}rem">
    <caption class="sr-only">Comparison of ${listJoin(names)} properties</caption>
    <thead><tr>
      <th scope="col"><span class="eyebrow eyebrow-sm">Property</span></th>
      ${shown.map((m) => html`<th scope="col"><span class="mat-name">${m.name}</span><span class="mat-sub">${m.guide.subtitle}</span></th>`)}
    </tr></thead>
    <tbody>
      ${MATERIAL_GUIDE_ROWS.map(
        (row) => html`<tr><th scope="row">${row.label}</th>${shown.map((m) => html`<td>${m.guide[row.key]}</td>`)}</tr>`,
      )}
    </tbody>
  </table>
</div>

<div class="measure-4 mt-12 prose-note">
  <p>${
    shown.some((m) => m.id === "PLA") && shown.some((m) => m.id === "PETG")
      ? html`Rule of thumb: if it's decorative or a prototype, choose <strong>PLA</strong>. If it clamps, carries load, lives outside or
    gets warm, spend the little extra on <strong>PETG</strong>. `
      : ""
  }Still unsure? Mention what the part is for in the notes when you submit your quote —
    we'll flag it if the material looks wrong.</p>
  <a href="/quote" class="btn-pill mt-8">Upload a model</a>
</div>
</div>`;

  return renderPage({
    pathname,
    title: "Materials",
    description: `${names.length === 2 ? names.join(" vs ") : listJoin(names)} compared: strength, flexibility, temperature and UV resistance, print quality and what to use each for.`,
    body,
  });
};

/* ------------------------------------------------------------------- faq */

const faq: Page = async (_request, pathname) => {
  // Answered from this shop's own settings, plus any entries it added itself.
  const faqs = await getFaq();
  const body = html`<div class="container page">
${pageIntro(
  "FAQ",
  "Questions, answered",
  "Everything customers usually ask before their first order. Anything missing? Get in touch — we're happy to help.",
)}
<div class="measure-3 mt-12 faq-list">
  ${faqs.map(
    (item) => html`<details class="tile faq-item">
    <summary><span class="faq-q">${item.q}<span class="faq-plus" aria-hidden="true">+</span></span></summary>
    <div class="faq-answer">
      <p>${item.a}</p>
      ${item.more ? html`<a href="${item.more.href}" class="faq-more">${item.more.label}</a>` : ""}
    </div>
  </details>`,
  )}
</div>
<div class="measure-3 mt-12"><a href="/contact" class="btn-ghost">Still curious? Contact us</a></div>
</div>`;

  return renderPage({
    pathname,
    title: "FAQ",
    description:
      "Frequently asked questions: file formats, turnaround, maximum size, colours, shipping, layer lines and durability.",
    body,
  });
};

/* --------------------------------------------------------------- contact */

/** Subjects offered — must match the allowlist in app/api/contact/route.ts. */
export const CONTACT_SUBJECTS = [
  "Quote question",
  "Bulk / repeat order",
  "Materials & finishing",
  "Something else",
] as const;

function field(label: string, control: SafeHtml, extra = ""): SafeHtml {
  return html`<label class="field${extra ? ` ${extra}` : ""}"><span class="field-label">${label}</span>${control}</label>`;
}

/** The message form; ./client/contact.ts submits it as JSON. */
function contactForm(): SafeHtml {
  return html`<form class="tile pad-6 sm-span-2" data-contact-form novalidate>
  <h2 class="text-lg strong">Send a message</h2>
  <p class="card-body mt-1h">Share the details here and it lands straight in our inbox.</p>
  <div class="grid sm-cols-2 mt-5">
    ${field("Name", html`<input name="name" required maxlength="120" autocomplete="name" placeholder="What should we call you?" class="input-base">`)}
    ${field(
      "Email",
      html`<input name="email" type="email" required maxlength="254" autocomplete="email" placeholder="Where should we reply?" class="input-base">
      <div class="suggestions" aria-label="Email domain suggestions" data-suggestions hidden></div>
      <p class="field-note" role="alert" data-email-note hidden></p>`,
    )}
  </div>
  ${field(
    "What's this about?",
    html`<select name="subject" class="input-base">${CONTACT_SUBJECTS.map((s) => html`<option value="${s}">${s}</option>`)}</select>`,
    "mt-4",
  )}
  ${field(
    "Message",
    html`<textarea name="message" rows="4" required maxlength="4000" placeholder="Tell us about your part, quantities, deadlines. No need to be formal." class="input-base"></textarea>`,
    "mt-4",
  )}
  <p class="form-error mt-4" role="alert" data-form-error hidden></p>
  <button type="submit" class="btn-pill btn-block sm-auto mt-6" data-submit>
    <span data-idle>Send it ${icon("send", "icon-sm", 2)}</span>
    <span data-busy hidden>${icon("loader", "icon-sm spin", 2)} Sending…</span>
  </button>
</form>
<div class="tile pad-6 sm-span-2 text-center" data-contact-sent hidden>
  <p class="text-lg strong">Sent. Thanks.</p>
  <p class="text-sm muted mt-2">We'll reply to your email soon. For anything urgent, WhatsApp is fastest.</p>
  <button type="button" class="btn-ghost mt-5" data-send-another>Send another</button>
</div>`;
}

const contact: Page = async (_request, pathname) => {
  const [profile, mail] = await Promise.all([getSiteProfile(), getMailConfig()]);
  const waUrl = profileWhatsappUrl(profile, "Hi! I have a question about 3D printing.");
  const { email, phone, address } = profile.contact;
  const phoneHref = phone.replace(/[^0-9+]/g, "");
  const mapUrl = siteConfig.googleMapsEmbedUrl;

  const body = html`<div class="container page">
${pageIntro(
  "Contact",
  "Say hello",
  "WhatsApp is the fastest way to reach us. It is where quotations are confirmed, materials are discussed and progress photos get shared.",
)}
<div class="measure-3 mt-12 grid sm-cols-2">
  <div class="tile tile-hover contact-card sm-span-2">
    ${icon("messageCircle", "icon-lg")}
    <h2 class="contact-card-title mt-3">WhatsApp</h2>
    <p class="card-body mt-1h">Quotes, questions, progress updates: everything happens here. Expect a reply within
      business hours, often much faster.</p>
    <div class="cta-slot">${
      waUrl
        ? html`<a href="${waUrl}" class="btn-pill" rel="noopener noreferrer" target="_blank">Chat on WhatsApp</a>`
        : html`<p class="text-sm faint">WhatsApp number not configured.</p>`
    }</div>
  </div>
  ${
    email || phone || address
      ? html`<div class="tile contact-lines sm-span-2">
    <h2 class="contact-card-title">Other ways to reach us</h2>
    ${email ? html`<p class="contact-line">${icon("mail", "icon-sm")}<a href="mailto:${email}" class="text-link">${email}</a></p>` : ""}
    ${phone ? html`<p class="contact-line">${icon("phone", "icon-sm")}<a href="tel:${phoneHref}" class="text-link">${phone}</a></p>` : ""}
    ${address ? html`<p class="contact-line top">${icon("mapPin", "icon-sm")}<span class="pre-line muted">${address}</span></p>` : ""}
  </div>`
      : ""
  }
  ${/* Only when messages can actually reach the shop (admin → Settings → Email). */ mail.live ? contactForm() : ""}
</div>
${
  mapUrl
    ? html`<div class="measure-3 mt-4"><div class="tile map-tile">
  <iframe src="${mapUrl}" sandbox="allow-scripts allow-same-origin allow-popups" title="Location map" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe>
</div></div>`
    : ""
}
</div>`;

  return renderPage({
    pathname,
    title: "Contact",
    description: `Reach ${profile.brandName} by WhatsApp${mail.live ? " or the contact form" : ""}.${profile.city ? ` Based in ${profile.city}, India.` : ""}`,
    scripts: mail.live ? ["contact"] : [],
    body,
  });
};

/* ----------------------------------------------------------- find models */

const findModels: Page = async (_request, pathname) => {
  const printer = await getPrinterProfile();
  const checks = [
    {
      title: "Which file do I download?",
      body: "STL, 3MF, OBJ and AMF all upload directly, and so do STEP/STP files, which we convert for you. If a model offers 3MF, take it — it carries units and orientation reliably, and if the file holds several parts we arrange and price all of them.",
    },
    {
      title: "Check the licence first",
      body: "Most models are free to print for yourself. Some are non-commercial, and some ask that you don't sell prints of them. The licence is on the model's page — worth ten seconds before you order.",
    },
    {
      title: "Check the size",
      body: `Our ${printer.name} prints up to ${printer.bedMm.join(" × ")} mm. Anything larger has to be split into parts. Upload it anyway — the quote page measures your file and tells you if it won't fit.`,
    },
  ];

  const body = html`<div class="container page">
${pageIntro(
  "Find models",
  "Where to get files to print",
  "You don't have to design anything to get something printed. These libraries hold millions of free, ready-to-print models — grab a file, upload it, and you'll have an exact price in under a minute.",
)}
<ul class="measure-4 mt-10 grid sm-cols-2">
  ${MODEL_SOURCES.map(
    (source) => html`<li><a href="${source.url}" target="_blank" rel="noopener noreferrer" class="tile tile-hover link-card pad-6">
    <div class="card-head"><h2 class="text-base strong">${source.name}</h2>${icon("externalLink", "icon-sm")}</div>
    <p class="card-body grow mt-3">${source.long}</p>
    <div class="meta-row mt-4"><span class="chip">${source.cost}</span><span class="text-xs faint">${source.url.replace(/^https:\/\//, "")}</span></div>
  </a></li>`,
  )}
</ul>
<section class="measure-4 mt-16" aria-labelledby="checks-title">
  <h2 id="checks-title" class="section-title">Before you order a print</h2>
  <div class="grid sm-cols-3 mt-8">
    ${checks.map(
      (check) => html`<article class="tile pad-5"><h3 class="card-title">${check.title}</h3><p class="card-body mt-2">${check.body}</p></article>`,
    )}
  </div>
</section>
<div class="measure-4 mt-12"><a href="/quote" class="btn-pill">Got a file? Get a quote</a></div>
</div>`;

  return renderPage({
    pathname,
    title: "Where to find 3D models",
    description:
      "Free libraries of ready-to-print 3D models — MakerWorld, Printables, Thingiverse, Yeggi, Thangs and Cults3D — plus which file formats we accept and what to check before ordering a print.",
    body,
  });
};

/* --------------------------------------------------------- recent prints */

const recentPrints: Page = async (_request, pathname) => {
  const [prints, { customMaterials }] = await Promise.all([getRecentPrints(), getStoredCatalogAvailability()]);
  const printerName = getPrinterSpec().name;
  const body = html`<div class="container page">
${pageIntro(
  "Recent prints",
  "Things we've printed",
  `Real parts off the ${printerName}, photographed as they came off the plate. No renders — if it's here, it printed.`,
)}
<div class="mt-10">${
    prints.length > 0
      ? recentPrintsGrid(prints, customMaterials)
      : html`<p class="text-sm muted">Nothing here yet — photos of recent jobs go up as they come off the printer.</p>`
  }</div>
<div class="cta-row mt-12">
  <a href="/quote" class="btn-pill">Print something like this</a>
  <a href="/find-models" class="btn-ghost">Find a model to print</a>
</div>
</div>`;

  return renderPage({
    pathname,
    title: "Recent prints",
    description: `Photos of real parts printed on our ${printerName} — what the machine actually produces, not renders.`,
    scripts: prints.length > 0 ? ["showcase"] : [],
    body,
  });
};

export const publicPages: Record<string, Page> = {
  "/": home,
  "/pricing": pricing,
  "/materials": materials,
  "/faq": faq,
  "/contact": contact,
  "/find-models": findModels,
  "/recent-prints": recentPrints,
};

