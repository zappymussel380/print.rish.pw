/**
 * /quote/details: the customer's details and the order summary, from the
 * quote this tab saved on /quote. Submitting creates the quotation and opens
 * its confirmation page.
 */
import {
  formatDuration,
  formatGrams,
  formatPaise,
  formatRoundOff,
  formatTaxRate,
  formatTotal,
  settingsKey,
  shippingParcelKey,
  withTax,
} from "@print/shared";
import { emailSuggestions, isProbablyEmail } from "@print/shared/email-hint";
import { catalogColourName, catalogMaterialName, type QuotePageData } from "./quote/catalog";
import { submitQuotation, type CheckoutError } from "./quote/checkout-client";
import { h, pageData, text } from "./quote/dom";
import { computePricing } from "./quote/pricing";
import { clear, getState, hydrate, persist, sliceCacheKey } from "./quote/store";
import { setBusy, showText } from "./forms";

const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });
const isValidPhone = (v: string) => /^\d{10}$/.test(v);

/** Reduce common Indian phone entry to the bare 10-digit mobile without ever
 *  silently dropping real digits. A +91 / 91 country prefix (12 digits total)
 *  or a leading 0 trunk prefix (11 digits) is stripped only when exactly 10
 *  digits then remain; anything else is kept verbatim so validation rejects it
 *  rather than truncating a pasted "+91 98765 43210" into a wrong-but-plausible
 *  "9198765432". */
export function normalizeMobile(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return digits;
}

const root = document.querySelector<HTMLElement>("[data-checkout]");
if (root) init(root);

function init(root: HTMLElement) {
  const { catalog, city } = pageData<QuotePageData>("quote-data");
  hydrate();
  persist();
  // Back/forward cache: the quote page may have changed the saved quote.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) location.reload();
  });

  const { models, slices, shipping } = getState();
  const { breakdown, ingesting, pending, completion } = computePricing(models, slices, catalog.pricing);
  const items = models
    .filter((m) => m.status === "ready" && m.server)
    .filter((m) => slices[sliceCacheKey(m.server!.id, settingsKey(m.config))]?.status === "done")
    .map((m) => ({ modelId: m.server!.id, config: m.config, fileName: m.fileName }));

  const empty = root.querySelector<HTMLElement>("[data-checkout-empty]")!;
  const main = root.querySelector<HTMLElement>("[data-checkout-main]")!;
  if (!breakdown || items.length === 0 || ingesting > 0) {
    text(
      empty.querySelector("p")!,
      ingesting > 0
        ? "A model is still being checked. Head back and wait for it to finish."
        : pending > 0
          ? "Your models are still being sliced. Head back and wait for pricing to finish."
          : "There are no priced models in your quote yet.",
    );
    empty.hidden = false;
    main.hidden = true;
    return;
  }
  empty.hidden = true;
  main.hidden = false;

  // Only trust the saved shipping estimate if it prices this quote's parcel —
  // the test the server applies to its token — so the total shown here is
  // exactly what submitting charges.
  const parcelKey = shippingParcelKey(breakdown.totals.grams, breakdown.totalPaise);
  const shippingValid = shipping && shipping.parcelKey === parcelKey ? shipping : null;
  const shippingStale = !!shipping && !shippingValid;
  // GST (when the shop adds it) is on the printing, setup fee and shipping.
  const { taxPaise, roundOffPaise, grandTotalPaise } = withTax(breakdown.totalPaise, shippingValid?.amountPaise ?? 0, catalog.tax);

  const row = (label: string, value: string, muted = false) =>
    h("div", { class: muted ? "sum-row muted" : "sum-row" }, h("span", null, label), h("span", { class: muted ? null : "strong-600" }, value));
  const printer = catalog.pricing.printers[catalog.pricing.defaultPrinterId]!.name;
  root.querySelector<HTMLElement>("[data-order-summary]")!.replaceChildren(
    h("p", { class: "eyebrow eyebrow-sm" }, "Order summary"),
    h(
      "ul",
      { class: "sum-items" },
      items.map(({ modelId, config, fileName }) => {
        const slice = slices[sliceCacheKey(modelId, settingsKey(config))];
        const grams = slice?.result ? slice.result.filamentGrams * config.quantity : 0;
        return h(
          "li",
          null,
          h("p", { class: "sum-item-name", title: fileName }, `${config.quantity > 1 ? `${config.quantity}× ` : ""}${fileName}`),
          h(
            "p",
            { class: "text-xs faint" },
            `${catalogMaterialName(catalog, config.material)} · ${catalogColourName(catalog, config.material, config.colour)} · ${formatGrams(grams)}`,
          ),
        );
      }),
    ),
    h(
      "div",
      { class: "sum-rows" },
      row("Materials", formatPaise(breakdown.totalPaise - breakdown.setupFeePaise)),
      row("Setup fee", formatPaise(breakdown.setupFeePaise)),
      shippingValid
        ? row(`Shipping (to ${shippingValid.pincode})`, formatPaise(shippingValid.amountPaise))
        : shippingStale
          ? row("Shipping", "Re-estimate: the quote changed", true)
          : row("Shipping", "Confirmed on WhatsApp", true),
      catalog.tax.enabled ? row(`GST (${formatTaxRate(catalog.tax.rateBp)})`, formatPaise(taxPaise)) : null,
      roundOffPaise !== 0 ? row("Round off", formatRoundOff(roundOffPaise), true) : null,
      row("Print time", formatDuration(breakdown.totals.printSeconds), true),
      completion ? row("Ready by", dateFmt.format(completion), true) : null,
    ),
    h("div", { class: "sum-total" }, h("span", null, "Total"), h("span", null, formatTotal(grandTotalPaise))),
    h(
      "p",
      { class: "sum-foot" },
      shippingValid
        ? "Includes estimated prepaid shipping. "
        : shippingStale
          ? "Your quote changed after you estimated shipping; go back to the quote builder and estimate it again. "
          : `Shipping is not included — ${city ? `pickup in ${city} or ` : ""}arranged over WhatsApp. `,
      `Estimate from real slicing on a ${printer}. Final confirmation over WhatsApp.`,
    ),
  );

  // ----------------------------------------------------------------- form
  const form = root.querySelector<HTMLFormElement>("[data-checkout-form]")!;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const nameInput = field("name");
  const cityInput = field("city");
  const email = field("email");
  const phone = field("phone");
  const notes = form.elements.namedItem("notes") as HTMLTextAreaElement;
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const suggestionBox = form.querySelector<HTMLElement>("[data-suggestions]")!;
  const formError = form.querySelector<HTMLElement>("[data-form-error]")!;
  const issueEl = (name: string) => form.querySelector<HTMLElement>(`[data-issue="${name}"]`)!;
  let submitting = false;
  let emailNote = "";
  let emailTimer: ReturnType<typeof setTimeout> | undefined;
  let issues: Record<string, string[]> = {};

  const paint = () => {
    for (const name of ["name", "city"]) {
      const issue = issues[name]?.[0] ?? "";
      showText(issueEl(name), issue);
      field(name).setAttribute("aria-invalid", String(!!issue));
    }
    const emailMsg = emailNote || issues.email?.[0] || "";
    showText(issueEl("email"), emailMsg);
    email.setAttribute("aria-invalid", String(!!emailMsg));
    const phoneNote = phone.value.length > 0 && !isValidPhone(phone.value) ? "Enter a 10-digit number." : "";
    const phoneMsg = phoneNote || issues.phone?.[0] || "";
    showText(issueEl("phone"), phoneMsg);
    phone.setAttribute("aria-invalid", String(!!phoneMsg));
    const canSubmit =
      !!nameInput.value.trim() && !!cityInput.value.trim() && isProbablyEmail(email.value) && isValidPhone(phone.value) && !submitting;
    if (!submitting) submit.disabled = !canSubmit;
  };

  const renderSuggestions = (list: string[]) => {
    suggestionBox.hidden = list.length === 0;
    suggestionBox.replaceChildren(
      ...list.map((s) =>
        h(
          "button",
          {
            type: "button",
            class: "chip chip-btn suggestion-chip",
            // Keep focus in the field, so picking doesn't blur it first.
            onmousedown: (e: MouseEvent) => e.preventDefault(),
            onclick: () => {
              email.value = s;
              renderSuggestions([]);
              emailNote = isProbablyEmail(s) ? "" : "Email looks invalid.";
              paint();
            },
          },
          s,
        ),
      ),
    );
  };

  form.addEventListener("input", () => paint());
  email.addEventListener("input", () => {
    renderSuggestions(emailSuggestions(email.value));
    clearTimeout(emailTimer);
    const value = email.value;
    emailTimer = setTimeout(() => {
      emailNote = value && !isProbablyEmail(value) ? "Email looks invalid." : "";
      paint();
    }, 1800);
  });
  email.addEventListener("blur", () => setTimeout(() => renderSuggestions([]), 120));
  phone.addEventListener("input", () => {
    const normal = normalizeMobile(phone.value);
    if (normal !== phone.value) phone.value = normal;
    paint();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (submit.disabled || submitting) return;
    submitting = true;
    setBusy(submit, true);
    issues = {};
    showText(formError, "");
    paint();
    try {
      // Send the saved shipping token even if the client thinks it is stale:
      // the customer chose delivery, so the server must judge the token and
      // 409 a changed quote ("re-estimate") rather than silently submitting a
      // delivery quote with zero shipping.
      const result = await submitQuotation(
        items.map(({ modelId, config }) => ({ modelId, config })),
        {
          name: nameInput.value,
          email: email.value,
          phone: phone.value,
          city: cityInput.value,
          ...(notes.value ? { notes: notes.value } : {}),
        } as never,
        shipping?.token,
      );
      clear();
      // Keep the bearer in the URL fragment: fragments are never sent in HTTP
      // requests, proxy logs, or Referer headers. The server also set a scoped
      // HttpOnly access cookie on the submission response.
      window.location.assign(`/quotation/${result.number}#token=${result.accessToken}`);
    } catch (err) {
      const error = err as CheckoutError;
      issues = error.issues ?? {};
      if (!error.issues) showText(formError, error.message);
      submitting = false;
      setBusy(submit, false);
      paint();
    }
  });
  paint();
}
