import type { Metadata } from "next";
import { AdminPageHeader } from "@/components/admin/admin-page-header";
import { BackupEditor } from "@/components/admin/backup-editor";
import { MailEditor } from "@/components/admin/mail-editor";
import { RetentionEditor } from "@/components/admin/retention-editor";
import { ShippingEditor } from "@/components/admin/shipping-editor";
import { TaxEditor } from "@/components/admin/tax-editor";
import { requireAdminPage } from "@/lib/admin-page";
import { getMailConfig, toMailAdminView } from "@print/server/lib/mail-settings";
import { getRetention } from "@print/server/lib/retention-settings";
import { getShippingConfig, toAdminView } from "@print/server/lib/shipping-settings";
import { getTax } from "@print/server/lib/tax-settings";

export const metadata: Metadata = { title: "Settings · Admin" };

export const dynamic = "force-dynamic";

/** Services the site connects to, and how it runs. */
export default async function SettingsPage() {
  await requireAdminPage();
  const [shipping, mail, tax, retention] = await Promise.all([
    getShippingConfig(),
    getMailConfig(),
    getTax(),
    getRetention(),
  ]);
  return (
    <>
      <AdminPageHeader
        title="Settings"
        lede="Courier estimates on the quote page, where contact-form messages go, GST on quotations, how long uploads and old quotations are kept, and a backup of all your settings."
      />
      <ShippingEditor initial={toAdminView(shipping)} />
      <MailEditor initial={toMailAdminView(mail)} />
      <TaxEditor initial={tax} />
      <RetentionEditor initial={retention.settings} saved={retention.saved} />
      <BackupEditor />
    </>
  );
}
