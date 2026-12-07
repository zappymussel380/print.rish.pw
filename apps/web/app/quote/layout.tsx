import type { ReactNode } from "react";
import { toPublicCatalog } from "@print/shared";
import { getCatalogAvailability } from "@print/server/lib/catalog-availability";
import { getMaterialHelper, toPublicHelper } from "@print/server/lib/material-helper";
import { getPricing } from "@print/server/lib/pricing-settings";
import { getTax, toPublicTax } from "@print/server/lib/tax-settings";
import { CatalogProvider } from "@/lib/use-catalog";

// Rates and colours are live admin settings, so every quote page is rendered
// per request with the values it will be priced at.
export const dynamic = "force-dynamic";

export default async function QuoteLayout({ children }: { children: ReactNode }) {
  const [availability, pricing, tax, helper] = await Promise.all([getCatalogAvailability(), getPricing(), getTax(), getMaterialHelper()]);
  return (
    <CatalogProvider
      value={{ ...toPublicCatalog(availability), pricing: pricing.catalog, tax: toPublicTax(tax), helper: toPublicHelper(helper, availability) }}
    >
      {children}
    </CatalogProvider>
  );
}
