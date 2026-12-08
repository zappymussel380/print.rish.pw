/** The live catalog the server embedded in the quote pages. */
import {
  colourName,
  materialName,
  type Catalog,
  type LayerHeightUm,
  type PublicMaterial,
  type PublicMaterialHelper,
  type PublicTax,
} from "@print/shared";

export interface PublicCatalog {
  materials: PublicMaterial[];
  /** Layer heights the shop offers (µm), never empty. */
  layerHeights: LayerHeightUm[];
  /** The live customer-facing rates (admin-editable) the quote is priced with. */
  pricing: Catalog;
  /** GST the shop adds on top, if any. */
  tax: PublicTax;
  /** "Help me choose": the needs a customer can tick and the materials'
   *  ratings; null when the shop has it off. */
  helper: PublicMaterialHelper | null;
}

/** What /quote and /quote/details hand their scripts. */
export interface QuotePageData {
  catalog: PublicCatalog;
  city: string | null;
  maxModels: number;
  maxUploadMb: number;
  /** The shop has courier estimates set up (admin → Shipping). */
  shipping: boolean;
  /** How long finished quotations are kept; null = for good. */
  quotationRetentionDays: number | null;
}

/** A material's name as the shop shows it (its own materials by the name it
 *  gave them). */
export function catalogMaterialName(catalog: PublicCatalog, material: string): string {
  return catalog.materials.find((m) => m.id === material)?.name ?? materialName(material);
}

/** Display name for a colour as the live catalog knows it — custom colours
 *  included — falling back to the palette lookup. */
export function catalogColourName(catalog: PublicCatalog, material: string, colour: string): string {
  return catalog.materials.find((m) => m.id === material)?.colours.find((c) => c.id === colour)?.name ?? colourName(colour);
}
