import type { Metadata } from "next";
import { Download } from "lucide-react";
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
import { WhatsAppLaunch } from "@/components/quote/whatsapp-launch";
import {
  ClearQuotationAccessFragment,
  QuotationAccessBridge,
} from "@/components/quote/quotation-access-bridge";
import { quotationAccessMatches } from "@print/server/lib/quotation-access";
import { getQuotationAccessCookie } from "@/lib/next-cookies";
import { getSiteProfile, profileWhatsappUrl } from "@print/server/lib/site-profile";

export const metadata: Metadata = {
  title: "Quotation confirmed",
  robots: { index: false, follow: false },
};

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

export default async function ConfirmationPage({
  params,
}: {
  params: Promise<{ number: string }>;
}) {
  const { number } = await params;

  const access = await findQuotationByNumber(number);
  const cookieToken = await getQuotationAccessCookie(number);

  if (
    !access ||
    !quotationAccessMatches(cookieToken, access.accessToken, access.accessTokenExpiresAt)
  ) {
    return <QuotationAccessBridge number={number} />;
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

  const pdfUrl = `/api/quotations/${quotation.number}/pdf`;

  return (
    <div className="mx-auto max-w-3xl px-5 py-16 sm:py-20">
      <ClearQuotationAccessFragment />
      <p className="eyebrow">Quotation confirmed</p>
      <h1 className="display-title mt-3">You&apos;re all set</h1>
      <p className="mt-5 max-w-xl text-[0.95rem] leading-7 text-muted">
        Your quotation <span className="font-[650] text-text">{quotation.number}</span> is saved.
        Continue on WhatsApp to confirm materials, timeline and payment — your PDF is attached below.
      </p>
      <div className="accent-divider mt-8" aria-hidden="true" />

      <div className="mt-8 flex flex-wrap items-center gap-3">
        {whatsappUrl && <WhatsAppLaunch url={whatsappUrl} />}
        <a href={pdfUrl} target="_blank" rel="noopener noreferrer" className="btn-ghost">
          <Download strokeWidth={1.8} className="h-4 w-4" />
          Download PDF
        </a>
        <span className="chip chip-accent">{STATUS_LABEL[quotation.status] ?? quotation.status}</span>
      </div>

      <div className="tile mt-10 p-6">
        <p className="eyebrow text-[0.7rem]">Summary</p>
        <ul className="mt-4 divide-y divide-line">
          {quotation.items.map((i) => (
            <li key={i.id} className="flex items-center justify-between gap-4 py-3 text-sm">
              <div className="min-w-0">
                <p className="font-[600]">
                  {i.quantity > 1 ? `${i.quantity}× ` : ""}
                  {i.materialName ?? materialName(i.material)} · {i.colourName ?? colourName(i.colour)}
                </p>
                <p className="text-xs text-faint">
                  {(i.layerHeightUm / 1000).toFixed(2)}mm · {i.infillPct}% ·{" "}
                  {formatGrams(Number(i.unitGrams) * i.quantity)}
                </p>
              </div>
              <span className="font-[600]">{formatPaise(i.subtotalPaise)}</span>
            </li>
          ))}
        </ul>

        <div className="mt-4 space-y-1.5 border-t border-line pt-4 text-sm">
          <div className="flex justify-between text-muted">
            <span>Setup fee</span>
            <span>{formatPaise(quotation.setupFeePaise)}</span>
          </div>
          {quotation.shippingPaise > 0 ? (
            <div className="flex justify-between text-muted">
              <span>Shipping{quotation.shippingPincode ? ` (to ${quotation.shippingPincode})` : ""}</span>
              <span>{formatPaise(quotation.shippingPaise)}</span>
            </div>
          ) : (
            <div className="flex justify-between text-muted">
              <span>Shipping</span>
              <span>Not included — confirmed over WhatsApp</span>
            </div>
          )}
          {quotation.taxPaise > 0 && quotation.taxRateBp != null ? (
            <div className="flex justify-between text-muted">
              <span>
                GST ({formatTaxRate(quotation.taxRateBp)}){quotation.taxGstin ? ` · GSTIN ${quotation.taxGstin}` : ""}
              </span>
              <span>{formatPaise(quotation.taxPaise)}</span>
            </div>
          ) : null}
          {quotation.roundOffPaise !== 0 ? (
            <div className="flex justify-between text-muted">
              <span>Round off</span>
              <span>{formatRoundOff(quotation.roundOffPaise)}</span>
            </div>
          ) : null}
          {quotation.estimatedCompletion && (
            <div className="flex justify-between text-muted">
              <span>Estimated ready</span>
              <span>{dateFmt.format(quotation.estimatedCompletion)}</span>
            </div>
          )}
        </div>
        <div className="mt-3 flex items-baseline justify-between border-t border-line pt-3">
          <span className="font-[650]">Total</span>
          <span className="text-2xl font-[750] text-accent">{formatTotal(quotation.totalPaise)}</span>
        </div>
      </div>

      <p className="mt-6 text-xs text-faint">
        This browser can reopen the quotation for 30 days. This is an estimate, not a tax invoice.
      </p>
    </div>
  );
}
