/**
 * The quote builder (/quote) and checkout (/quote/details). The markup is
 * rendered here; ./client/quote-builder.ts and ./client/quote-details.ts
 * drive it from the quote saved in the tab (sessionStorage). The live catalog
 * travels in a JSON data block, which the CSP does not treat as script.
 */
import { formatPaise, formatTaxRate, MAX_QUANTITY, toPublicCatalog } from "@print/shared";
import type { QuotePageData } from "../client/quote/catalog";
import { ACCEPTED_EXTENSIONS, ACCEPT_ATTR } from "../client/quote/upload-client";
import { getCatalogAvailability } from "../lib/catalog-availability";
import { env } from "../lib/env";
import { getMaterialHelper, toPublicHelper } from "../lib/material-helper";
import { getPricing } from "../lib/pricing-settings";
import { getPrinterSpec, shopReady } from "../lib/printer";
import { getRetention } from "../lib/retention-settings";
import { getShippingConfig } from "../lib/shipping-settings";
import { getSiteProfile } from "../lib/site-profile";
import { getTax, toPublicTax } from "../lib/tax-settings";
import { html, raw, type SafeHtml } from "./html";
import { icon } from "./icons";
import { pageIntro, renderPage } from "./layout";

async function pageData(): Promise<QuotePageData> {
  const [availability, { catalog: pricing }, tax, helper, shipping, retention, profile] = await Promise.all([
    getCatalogAvailability(),
    getPricing(),
    getTax(),
    getMaterialHelper(),
    getShippingConfig(),
    getRetention(),
    getSiteProfile(),
  ]);
  return {
    catalog: {
      ...toPublicCatalog(availability),
      pricing,
      tax: toPublicTax(tax),
      helper: toPublicHelper(helper, availability),
    },
    city: profile.city || null,
    maxModels: env.maxModelsPerSession,
    maxUploadMb: env.maxUploadMb,
    shipping: shipping.live,
    quotationRetentionDays: retention.policy.quotationRetentionDays,
  };
}

/** JSON inside <script type="application/json">: `<` is escaped so no
 *  string in it can close the element. */
function dataBlock(data: QuotePageData): SafeHtml {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return html`<script type="application/json" id="quote-data">${raw(json)}</script>`;
}

const spinner = (label: string) => html`<span data-busy hidden>${icon("loader", "icon-sm spin", 2)} ${label}</span>`;

export async function quotePage(_request: Request, pathname: string): Promise<Response> {
  // A new shop takes no quotes until its printer and a filament are set up.
  if (!(await shopReady())) {
    const body = html`<div class="container page">
${pageIntro("Instant quote", "Coming soon.", "We're setting up our printer and materials. Instant quotes open here shortly — until then, get in touch and we'll quote by hand.")}
<p class="mt-8"><a href="/contact" class="btn-pill">Contact us</a></p>
</div>`;
    return renderPage({ pathname, title: "Quote", body });
  }
  const data = await pageData();
  const { pricing, tax } = data.catalog;
  const body = html`<div class="container page">
${pageIntro(
  "Instant quote",
  "Upload. Slice. Price.",
  `Drop in your models and we'll slice every one with a real ${getPrinterSpec().name} profile. You'll see exact filament, print time and price — then tweak settings and watch the quote update.`,
)}
<div class="builder mt-12" data-quote-builder>
  <div class="tile session-banner" data-session-banner hidden>
    <p class="text-sm muted">You have <span class="strong" data-banner-count></span> <span data-banner-noun></span> saved in this browser. Reload <span data-banner-pronoun></span> into the quote or clear the queue.</p>
    <div class="banner-actions">
      <button type="button" class="btn-pill btn-sm" data-banner-reload>${icon("refresh", "icon-sm", 1.8)} Reload models</button>
      <button type="button" class="btn-ghost btn-sm" data-banner-clear><span data-idle>${icon("trash", "icon-sm", 1.8)} Clear queue</span>${spinner("Clearing...")}</button>
    </div>
  </div>

  <div class="tile dropzone" role="button" tabindex="0" aria-label="Upload 3D model files" aria-disabled="false" data-dropzone>
    <span class="dropzone-icon">${icon("uploadCloud", "icon-xl", 1.65)}</span>
    <div>
      <p class="dropzone-title" data-zone-title>Drop your models here</p>
      <p class="mt-1 text-sm muted" data-zone-hint>or click to browse — STL, 3MF, OBJ, AMF</p>
    </div>
    <span class="btn-ghost btn-sm dropzone-btn" data-zone-button>Choose files</span>
    <input type="file" multiple accept="${ACCEPT_ATTR}" class="sr-only" tabindex="-1" aria-hidden="true" data-file-input>
  </div>
  <p class="mt-3 text-center text-xs faint">Accepted: ${ACCEPTED_EXTENSIONS.join(", ")} · ${data.maxUploadMb} MB per file · up to ${data.maxModels} files · quantities up to ${MAX_QUANTITY} per model</p>
  <div role="alert" class="duplicates" data-duplicates hidden></div>
  <ul class="rejected" aria-live="polite" data-rejected hidden></ul>

  <div data-models hidden>
    <div class="count-row">
      <p class="text-sm muted" data-model-count></p>
      <button type="button" class="clear-btn" data-clear>${icon("rotateCcw", "icon-sm")} Clear quote</button>
      <span class="clear-confirm" data-clear-confirm hidden>
        <span class="muted">Clear everything?</span>
        <button type="button" class="clear-yes" data-clear-yes>Yes, clear</button>
        <button type="button" class="clear-cancel" data-clear-cancel>Cancel</button>
      </span>
    </div>
    <ul class="model-list" data-model-list></ul>
    ${data.shipping ? shippingBox(data.city) : ""}
  </div>

  <div class="summary-bar" data-summary hidden>
    <div class="summary-inner">
      <div class="metrics">
        ${metric("Models", "models")}
        ${metric("Filament", "grams")}
        ${metric("Print time", "time")}
        ${metric("Ready by", "ready")}
        ${metric(tax.enabled ? "Total incl. GST" : "Total", "total", true)}
      </div>
      <div class="summary-actions">
        <span class="summary-status" role="status" data-sum-ingest hidden>${icon("loader", "icon-xs spin")}<span></span></span>
        <span class="summary-status" data-sum-slicing hidden>${icon("loader", "icon-xs spin")}<span></span></span>
        <span class="summary-failed" data-sum-failed hidden></span>
        <a href="/quote/details" class="btn-pill btn-sm" data-continue hidden>Continue ${icon("arrowRight", "icon-sm", 2)}</a>
        <button type="button" class="btn-pill btn-sm" disabled aria-disabled="true" data-continue-off>Continue ${icon("arrowRight", "icon-sm", 2)}</button>
      </div>
    </div>
    <p class="summary-note">Includes a ${formatPaise(pricing.setupFeePaise)} one-time setup fee${tax.enabled ? ` and ${formatTaxRate(tax.rateBp)} GST` : ""}. Prices come from real slicing; final confirmation happens over WhatsApp.</p>
  </div>
</div>
</div>
${dataBlock(data)}`;
  return renderPage({ pathname, title: "Get a quote", description: "Upload your STL, 3MF, OBJ or AMF models and get an instant quote built from real OrcaSlicer slicing — no guesswork.", scripts: ["quote-builder"], body });
}

function metric(label: string, name: string, accent = false): SafeHtml {
  return html`<div><span class="metric-label">${label}</span><span class="metric-value${accent ? " accent" : ""}" data-metric="${name}">—</span></div>`;
}

function shippingBox(city: string | null): SafeHtml {
  return html`<div class="tile shipping mt-6" data-shipping hidden>
  <div class="shipping-head">${icon("truck", "icon accent")}<h2 class="text-sm strong">Estimate shipping</h2><span class="chip">Optional</span></div>
  <p class="shipping-lede">Your quote is complete without this — skip straight to Continue if you like. Enter a pincode only to preview prepaid shipping${city ? ` from ${city}` : ""} for your parts + 200${raw("&nbsp;")}g of packaging. Final shipping is confirmed over WhatsApp either way.</p>
  <form class="shipping-form">
    <input inputmode="numeric" placeholder="Delivery pincode" aria-label="Delivery pincode" aria-describedby="pincode-hint" class="input-base pincode" data-pincode>
    <button type="submit" class="btn-pill btn-sm" disabled><span data-idle>Estimate</span>${spinner("Checking…")}</button>
    <span id="pincode-hint" class="text-xs faint">6-digit pincode</span>
  </form>
  <div class="shipping-result" data-ship-result hidden>
    <div><p class="text-sm strong">Estimated shipping</p><p class="mt-0h text-xs muted" data-ship-days hidden></p></div>
    <p class="shipping-amount" data-ship-amount></p>
  </div>
  <p class="mt-3 text-xs danger" role="alert" data-ship-error hidden></p>
</div>`;
}

export async function quoteDetailsPage(_request: Request, pathname: string): Promise<Response> {
  const data = await pageData();
  const days = data.quotationRetentionDays;
  const label = (text: string, extra?: SafeHtml) => html`<span class="field-label">${text}${extra ?? ""}</span>`;
  const body = html`<div class="container page">
${pageIntro("Almost there", "Review & submit", "Check your order, add your details, and we'll generate your quotation and hand off to WhatsApp.")}
<div data-checkout>
  <div class="checkout-empty" data-checkout-empty hidden>
    <p class="muted"></p>
    <a href="/quote" class="btn-ghost mt-6">Back to the quote builder</a>
  </div>
  <div class="checkout" data-checkout-main hidden>
    <form class="checkout-form" novalidate data-checkout-form>
      <h2 class="section-title">Your details</h2>
      <p class="mt-2 text-sm muted">We'll generate your quotation and open WhatsApp so you can confirm with us directly.</p>
      <div class="checkout-fields mt-6">
        <label class="field">${label("Name")}<input name="name" class="input-base" autocomplete="name" required><span class="field-note" data-issue="name" hidden></span></label>
        <label class="field">${label("City")}<input name="city" class="input-base" autocomplete="address-level2" required><span class="field-note" data-issue="city" hidden></span></label>
        <label class="field">${label("Email")}<input name="email" type="email" inputmode="email" autocomplete="email" class="input-base" required>
          <span class="suggestions" aria-label="Email domain suggestions" data-suggestions hidden></span>
          <span class="field-note" role="alert" data-issue="email" hidden></span></label>
        <label class="field">${label("Phone")}<input name="phone" type="tel" inputmode="numeric" autocomplete="tel-national" placeholder="10-digit mobile" class="input-base" required>
          <span class="field-note" role="alert" data-issue="phone" hidden></span></label>
      </div>
      <p class="mt-4 privacy-note">We store and use your contact and delivery details only to process this order. ${
        days === null
          ? "Our quotation record, PDF and remaining local files are kept with the shop's records; ask and they're deleted."
          : `Our live quotation record, PDF and remaining local files have a retention period of at most ${days} days after the order is completed or cancelled, then the next daily cleanup removes them.`
      } We never analyze or sell these details, or use them for marketing. Processing may share them with the operator's WhatsApp, Telegram and email accounts, and with the shipping provider. Provider and backup copies follow their own retention schedules.</p>
      <label class="field mt-4">${label("Notes", html` <span class="label-aside">(optional)</span>`)}
        <textarea name="notes" rows="3" maxlength="2000" placeholder="Colours, deadlines, finishing, anything we should know…" class="input-base notes"></textarea></label>
      <p class="form-error mt-4" role="alert" data-form-error hidden></p>
      <button type="submit" class="btn-pill mt-6 sm-auto checkout-submit" disabled>
        <span data-idle>Get my quotation ${icon("arrowRight", "icon-sm", 2)}</span>
        ${spinner("Generating quotation…")}
      </button>
      <p class="mt-3 text-xs faint">No payment now. This creates a quotation and a WhatsApp message — you confirm from there.</p>
    </form>
    <aside class="checkout-aside"><div class="tile pad-5 order-summary" data-order-summary></div></aside>
  </div>
</div>
</div>
${dataBlock(data)}`;
  return renderPage({ pathname, title: "Review & submit", description: "Review your 3D-printing quote and share your contact details to receive it.", scripts: ["quote-details"], body });
}
