/**
 * The two non-marketing pages outside the admin: the quotation
 * confirmation (private, cookie- or link-gated) and the admin sign-in form.
 * Both are noindex and served private/no-store by the router.
 */
import { findQuotationByNumber, findQuotationWithItems } from "@print/db";
import {
  buildWhatsAppUrl,
  colourName,
  formatGrams,
  formatPaise,
  formatRoundOff,
  formatTaxRate,
  formatTotal,
  materialName,
  summariseItems,
} from "@print/shared";
import { getQuotationAccessCookie, quotationAccessMatches } from "../lib/quotation-access";
import { MIN_ADMIN_PASSWORD, adminSetupOpen } from "../lib/admin-auth";
import { getSiteProfile, profileWhatsappUrl } from "../lib/site-profile";
import { html } from "./html";
import { icon } from "./icons";
import { renderPage } from "./layout";

const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });

const STATUS_LABEL: Record<string, string> = {
  PENDING: "Pending review",
  QUOTED: "Quoted",
  APPROVED: "Approved",
  PRINTING: "Printing",
  COMPLETED: "Completed",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

/** /quotation/[number]. Without a valid access cookie this renders the bridge:
 *  ./client/quotation.ts trades the #token fragment (never sent to the
 *  server) for the cookie, then reloads. */
export async function quotationPage(_request: Request, pathname: string, number: string): Promise<Response> {
  const access = await findQuotationByNumber(number);
  const cookieToken = await getQuotationAccessCookie(number);

  if (!access || !quotationAccessMatches(cookieToken, access.accessToken, access.accessTokenExpiresAt)) {
    return renderPage({
      pathname,
      title: "Quotation",
      noindex: true,
      scripts: ["quotation"],
      body: html`<div class="bridge" data-quotation-bridge="${number}">
  <div data-state="checking">
    <p class="eyebrow">Checking link</p>
    <h1 class="display-title mt-3">Opening your quotation…</h1>
    <p class="muted mt-5">Verifying the private access link.</p>
  </div>
  <div data-state="invalid" hidden>
    <p class="eyebrow">Not found</p>
    <h1 class="display-title mt-3">Can’t open this quotation</h1>
    <p class="muted mt-5">This link is invalid or has expired. If you just submitted a quote, use the exact link you were given.</p>
    <a href="/quote" class="btn-pill mt-8">Start a new quote</a>
  </div>
</div>`,
    });
  }

  const quotation = await findQuotationWithItems(access.id);
  if (!quotation) throw new Error(`Quotation ${number} disappeared`);

  const materialsSummary = summariseItems(
    quotation.items.map((i) => ({
      material: i.material,
      colour: i.colour,
      colourName: i.colourName,
      materialName: i.materialName,
      quantity: i.quantity,
    })),
  );
  const profile = await getSiteProfile();
  const whatsappUrl = profile.contact.whatsappNumber
    ? buildWhatsAppUrl({
        number: profile.contact.whatsappNumber,
        brandName: profile.brandName,
        quotationNumber: quotation.number,
        customerName: quotation.customerName,
        materialsSummary,
        totalPaise: quotation.totalPaise,
        shippingPaise: quotation.shippingPaise,
        shippingPincode: quotation.shippingPincode,
        // Checkout lands here, so this is the message customers actually send.
        ...(quotation.taxPaise > 0
          ? {
              taxPaise: quotation.taxPaise,
              ...(quotation.taxRateBp != null ? { taxRate: formatTaxRate(quotation.taxRateBp) } : {}),
            }
          : {}),
        notes: quotation.notes,
      })
    : profileWhatsappUrl(profile);
  const pdfUrl = `/api/quotations/${encodeURIComponent(quotation.number)}/pdf`;

  const body = html`<div class="narrow page" data-quotation-confirmed>
  <p class="eyebrow">Quotation confirmed</p>
  <h1 class="display-title mt-3">You're all set</h1>
  <p class="lede lede-width mt-5">Your quotation <span class="strong">${quotation.number}</span> is saved.
    Continue on WhatsApp to confirm materials, timeline and payment — your PDF is attached below.</p>
  <div class="accent-divider mt-8" aria-hidden="true"></div>

  <div class="cta-row mt-8">
    ${whatsappUrl ? html`<a href="${whatsappUrl}" target="_blank" rel="noopener noreferrer" class="btn-pill" data-whatsapp-launch>${icon("messageCircle", "icon-sm", 2)} Continue on WhatsApp</a>` : ""}
    <a href="${pdfUrl}" target="_blank" rel="noopener noreferrer" class="btn-ghost">${icon("download", "icon-sm", 1.8)} Download PDF</a>
    <span class="chip chip-accent">${STATUS_LABEL[quotation.status] ?? quotation.status}</span>
  </div>

  <div class="tile pad-6 mt-10">
    <p class="eyebrow eyebrow-sm">Summary</p>
    <ul class="quote-lines mt-4">
      ${quotation.items.map(
        (i) => html`<li class="quote-line">
        <div class="what">
          <p>${i.quantity > 1 ? `${i.quantity}× ` : ""}${i.materialName ?? materialName(i.material)} · ${i.colourName ?? colourName(i.colour)}</p>
          <p class="text-xs faint">${(i.layerHeightUm / 1000).toFixed(2)}mm · ${i.infillPct}% · ${formatGrams(Number(i.unitGrams) * i.quantity)}</p>
        </div>
        <span>${formatPaise(i.subtotalPaise)}</span>
      </li>`,
      )}
    </ul>
    <div class="quote-totals">
      <div><span>Setup fee</span><span>${formatPaise(quotation.setupFeePaise)}</span></div>
      ${
        quotation.shippingPaise > 0
          ? html`<div><span>Shipping${quotation.shippingPincode ? ` (to ${quotation.shippingPincode})` : ""}</span><span>${formatPaise(quotation.shippingPaise)}</span></div>`
          : html`<div><span>Shipping</span><span>Not included — confirmed over WhatsApp</span></div>`
      }
      ${
        quotation.taxPaise > 0 && quotation.taxRateBp != null
          ? html`<div><span>GST (${formatTaxRate(quotation.taxRateBp)})${quotation.taxGstin ? ` · GSTIN ${quotation.taxGstin}` : ""}</span><span>${formatPaise(quotation.taxPaise)}</span></div>`
          : ""
      }
      ${quotation.roundOffPaise !== 0 ? html`<div><span>Round off</span><span>${formatRoundOff(quotation.roundOffPaise)}</span></div>` : ""}
      ${quotation.estimatedCompletion ? html`<div><span>Estimated ready</span><span>${dateFmt.format(quotation.estimatedCompletion)}</span></div>` : ""}
    </div>
    <div class="quote-total"><span>Total</span><span>${formatTotal(quotation.totalPaise)}</span></div>
  </div>

  <p class="text-xs faint mt-6">This browser can reopen the quotation for 30 days. This is an estimate, not a tax invoice.</p>
</div>`;

  return renderPage({ pathname, title: "Quotation confirmed", noindex: true, scripts: ["quotation"], body });
}

/** /admin/login. ./client/login.ts posts the password to /api/admin/login.
 *  A new shop has no password yet: then this is where the first visitor
 *  creates one, with the one-time setup code from the container's log. */
export async function adminLoginPage(_request: Request, pathname: string): Promise<Response> {
  if (await adminSetupOpen()) {
    const body = html`<div class="login">
  <div class="login-kicker">${icon("lock", "icon", 1.8)}<span class="eyebrow">Admin · first run</span></div>
  <h1 class="section-title">Create the admin password</h1>
  <p class="text-sm muted mt-2">Welcome! To prove this is your shop, enter the setup code from the container's log:</p>
  <pre class="text-xs muted mt-2"><code>docker logs print-farm 2&gt;&amp;1 | grep "setup code"</code></pre>
  <form class="mt-6" data-claim-form novalidate>
    <label class="field">
      <span class="field-label">Setup code</span>
      <input type="text" name="code" autofocus autocomplete="off" spellcheck="false" class="input-base claim-code" placeholder="XXXX-XXXX" required>
    </label>
    <label class="field mt-4">
      <span class="field-label">New admin password</span>
      <input type="password" name="password" autocomplete="new-password" minlength="${String(MIN_ADMIN_PASSWORD)}" maxlength="72" class="input-base" required>
      <span class="text-xs faint">${MIN_ADMIN_PASSWORD}–72 characters.</span>
    </label>
    <label class="field mt-4">
      <span class="field-label">Repeat it</span>
      <input type="password" name="confirm" autocomplete="new-password" class="input-base" required>
    </label>
    <p class="form-error mt-3" role="alert" data-form-error hidden></p>
    <button type="submit" class="btn-pill btn-block mt-6" data-submit disabled>
      <span data-idle>Create and sign in</span>
      <span data-busy hidden>${icon("loader", "icon-sm spin", 2)}<span class="sr-only">Saving</span></span>
    </button>
  </form>
</div>`;
    return renderPage({ pathname, title: "Set up", noindex: true, scripts: ["login"], body });
  }
  const body = html`<div class="login">
  <div class="login-kicker">${icon("lock", "icon", 1.8)}<span class="eyebrow">Admin</span></div>
  <h1 class="section-title">Sign in</h1>
  <p class="text-sm muted mt-2">Enter the admin password to manage quotations.</p>
  <form class="mt-8" data-login-form>
    <label class="field">
      <span class="field-label">Password</span>
      <input type="password" name="password" autofocus autocomplete="current-password" class="input-base" required>
    </label>
    <p class="form-error mt-3" role="alert" data-form-error hidden></p>
    <button type="submit" class="btn-pill btn-block mt-6" data-submit disabled>
      <span data-idle>Sign in</span>
      <span data-busy hidden>${icon("loader", "icon-sm spin", 2)}<span class="sr-only">Signing in</span></span>
    </button>
  </form>
  <p class="text-xs faint mt-6">Forgot it? Run <code>docker exec -it print-farm print-farm admin-password</code> on the server.</p>
</div>`;
  return renderPage({ pathname, title: "Sign in", noindex: true, scripts: ["login"], body });
}
