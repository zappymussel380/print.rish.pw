/** /admin/site: the shop's profile and the FAQ. */
import type { CustomMaterialNames, FaqEntry, FaqSettings, SiteProfile } from "@print/shared";
import { mountAll, pageData } from "./admin/kit";
import { mountFaq, mountSite } from "./admin/site";

interface Data {
  profile: SiteProfile | null;
  materialNames: CustomMaterialNames;
  generated: FaqEntry[];
  faq: FaqSettings;
}

const data = pageData<Data>("admin-data");
mountAll({
  site: (ed) => mountSite(ed, data.profile, data.materialNames),
  faq: (ed) => mountFaq(ed, data.generated, data.faq),
});
