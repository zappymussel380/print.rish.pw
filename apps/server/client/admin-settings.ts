/** /admin/settings: shipping, email, GST, file clean-up, backup & restore. */
import type { MailAdminView, RetentionSettings, ShippingAdminView, TaxSettings } from "@print/shared";
import { mountAll, pageData } from "./admin/kit";
import { mountBackup } from "./admin/backup";
import { mountMail, mountRetention, mountShipping, mountTax } from "./admin/settings";

interface Data {
  shipping: ShippingAdminView;
  mail: MailAdminView;
  tax: TaxSettings;
  retention: { settings: RetentionSettings; saved: boolean };
}

const data = pageData<Data>("admin-data");
mountAll({
  shipping: (ed) => mountShipping(ed, data.shipping),
  mail: (ed) => mountMail(ed, data.mail),
  tax: (ed) => mountTax(ed, data.tax),
  retention: (ed) => mountRetention(ed, data.retention.settings, data.retention.saved),
  backup: (ed) => mountBackup(ed),
});
