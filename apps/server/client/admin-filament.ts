/** /admin/filament: catalog, material helper, the shop's own materials, rates
 *  and (advanced mode) slicer profiles. */
import type { CustomMaterialNames, MaterialHelperSettings, PricingInput } from "@print/shared";
import type { SlicerProfilesState } from "../lib/slicer-profiles";
import { mountCatalog, type EditorCatalog } from "./admin/catalog";
import { mountHelper } from "./admin/helper";
import { mountAll, pageData } from "./admin/kit";
import { initProfiles, mountCustomMaterials, mountSlicerProfiles } from "./admin/profiles";
import { mountRates } from "./admin/rates";

interface Data {
  catalog: EditorCatalog;
  sellPerGramPaise: Record<string, number>;
  helper: MaterialHelperSettings;
  slicerProfiles: SlicerProfilesState;
  materialNames: CustomMaterialNames;
  pricing: PricingInput;
}

const data = pageData<Data>("admin-data");
initProfiles(data.slicerProfiles);
mountAll({
  catalog: (ed) => mountCatalog(ed, data.catalog, data.sellPerGramPaise),
  helper: (ed) => mountHelper(ed, data.helper, data.catalog),
  "custom-materials": (ed) => mountCustomMaterials(ed, data.catalog, data.materialNames),
  rates: (ed) => mountRates(ed, data.pricing, data.materialNames),
  "slicer-profiles": (ed) => mountSlicerProfiles(ed),
});
