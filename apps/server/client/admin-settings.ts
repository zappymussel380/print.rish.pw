/** /admin/settings: the server (web address, proxy, printer), shipping, email, GST, file clean-up, backup & restore. */
import type { MailAdminView, RetentionSettings, ShippingAdminView, TaxSettings } from "@print/shared";
import type { ServerSettingsView } from "../lib/server-settings";
import { mountAll, pageData } from "./admin/kit";
import { mountServer } from "./admin/server";
import { mountBackup } from "./admin/backup";
import { mountMail, mountRetention, mountShipping, mountTax } from "./admin/settings";

interface Data {
  server: ServerSettingsView;
  shipping: ShippingAdminView;
  mail: MailAdminView;
  tax: TaxSettings;
  retention: { settings: RetentionSettings; saved: boolean };
}

const data = pageData<Data>("admin-data");
mountAll({
  server: (ed) => mountServer(ed, data.server),
  shipping: (ed) => mountShipping(ed, data.shipping),
  mail: (ed) => mountMail(ed, data.mail),
  tax: (ed) => mountTax(ed, data.tax),
  retention: (ed) => mountRetention(ed, data.retention.settings, data.retention.saved),
  backup: (ed) => mountBackup(ed),
});
