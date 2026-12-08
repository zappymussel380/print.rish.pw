/** /admin/recent-prints: the public showcase. */
import type { CustomMaterialNames, RecentPrint } from "@print/shared";
import { mountAll, pageData } from "./admin/kit";
import { mountShowcase } from "./admin/showcase";

const data = pageData<{ prints: RecentPrint[]; materialNames: CustomMaterialNames }>("admin-data");
mountAll({ showcase: (ed) => mountShowcase(ed, data.prints, data.materialNames) });
