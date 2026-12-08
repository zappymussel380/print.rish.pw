/**
 * Admin → Settings: shipping, email, GST, file clean-up, backup & restore.
 * Each editor keeps its state in one object and re-renders it whole.
 */
import {
  GSTIN_RE,
  HSN_RE,
  MAIL_FIELD_MAX,
  PICKUP_PINCODE_RE,
  RETENTION_BOUNDS,
  SHIPPING_EMAIL_MAX,
  TAX_RATE_MAX_BP,
  formatTaxRate,
  type MailAdminView,
  type MailProvider,
  type RetentionSettings,
  type ShippingAdminView,
  type TaxSettings,
} from "@print/shared";
import {
  api,
  button,
  checkbox,
  field,
  h,
  hint,
  iconEl,
  legend,
  messageOf,
  note,
  renderer,
  row,
  setDirty,
  textInput,
  type Child,
  type Editor,
} from "./kit";

// -------------------------------------------------------------------- GST

/** GST added to quotations: when on, every new quote, checkout, PDF and
 *  WhatsApp message shows it. Issued quotations keep theirs. */
export function mountTax(ed: Editor, initial: TaxSettings): void {
  const s = {
    view: initial,
    enabled: initial.enabled,
    rate: String(initial.rateBp / 100),
    hsn: initial.hsn,
    gstin: initial.gstin,
    dirty: false,
    saving: false,
    error: null as string | null,
  };
  const touch = (patch: Partial<typeof s>) => {
    Object.assign(s, patch, { dirty: true, error: null });
    setDirty(ed.name, true);
    render();
  };

  const save = async () => {
    s.saving = true;
    s.error = null;
    render();
    const ratePct = Number(s.rate);
    const result = await api<TaxSettings>("/api/admin/tax", {
      method: "PUT",
      json: { enabled: s.enabled, ratePct, hsn: s.hsn.trim(), gstin: s.gstin.trim().toUpperCase() },
    });
    s.saving = false;
    if (!result.ok || !result.data) s.error = messageOf(result, "Saving GST failed.");
    else {
      s.view = result.data;
      s.dirty = false;
      setDirty(ed.name, false);
    }
    render();
  };

  const view = (): Child[] => {
    ed.status(s.view.enabled ? formatTaxRate(s.view.rateBp) : "off");
    const ratePct = Number(s.rate);
    const badRate = s.rate.trim() === "" || !Number.isFinite(ratePct) || ratePct < 0 || ratePct > TAX_RATE_MAX_BP / 100;
    const badHsn = s.hsn !== "" && !HSN_RE.test(s.hsn);
    const badGstin = s.gstin !== "" && !GSTIN_RE.test(s.gstin.toUpperCase());
    return [
      note(
        "When on, GST is added on top of the printing, setup fee and shipping on every new quote, and the quotation PDF shows the rate, your HSN/SAC code and GSTIN. Your rates stay pre-tax. Quotations are estimates, not tax invoices; issued ones keep the GST they were issued with.",
      ),
      checkbox("Add GST to quotations", s.enabled, (on) => touch({ enabled: on })),
      h(
        "div",
        { class: "form-grid cols-3" },
        field("Rate (%)", textInput({ value: s.rate, invalid: badRate, class: "tabular", attrs: { inputmode: "decimal" }, onInput: (v) => touch({ rate: v }) })),
        field(
          "HSN / SAC code",
          textInput({ value: s.hsn, invalid: badHsn, class: "tabular", attrs: { inputmode: "numeric", maxlength: 8, placeholder: "e.g. 9988" }, onInput: (v) => touch({ hsn: v.trim() }) }),
        ),
        field(
          "Your GSTIN",
          textInput({ value: s.gstin, invalid: badGstin, class: "tabular uppercase", attrs: { maxlength: 15, placeholder: "15 characters" }, onInput: (v) => touch({ gstin: v.toUpperCase() }) }),
        ),
      ),
      row(
        button("Save GST", save, { disabled: !s.dirty || badRate || badHsn || badGstin, busy: s.saving, busyText: "Saving…" }),
        s.error ? hint(s.error, "danger", "alert") : s.dirty ? hint("Unsaved changes · applies to new quotes only") : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}

// --------------------------------------------------------------- shipping

/** Courier estimates on the quote page, through the shop's Shiprocket API
 *  user. The password is write-only. */
export function mountShipping(ed: Editor, initial: ShippingAdminView): void {
  const s = {
    view: initial,
    enabled: initial.enabled || initial.source === "none",
    email: initial.email,
    password: "",
    pincode: initial.pickupPincode,
    dirty: false,
    saving: false,
    error: null as string | null,
  };
  const touch = (patch: Partial<typeof s>) => {
    Object.assign(s, patch, { dirty: true });
    setDirty(ed.name, true);
    render();
  };

  const save = async () => {
    s.saving = true;
    s.error = null;
    render();
    const result = await api<ShippingAdminView>("/api/admin/shipping", {
      method: "PUT",
      json: { enabled: s.enabled, email: s.email.trim(), password: s.password, pickupPincode: s.pincode.trim() },
    });
    s.saving = false;
    if (!result.ok || !result.data) s.error = messageOf(result, "Saving shipping settings failed.");
    else {
      s.view = result.data;
      s.password = "";
      s.dirty = false;
      setDirty(ed.name, false);
    }
    render();
  };

  const view = (): Child[] => {
    const v = s.view;
    ed.status(v.live ? "on" : "off");
    const badPincode = s.pincode.trim() !== "" && !PICKUP_PINCODE_RE.test(s.pincode.trim());
    const status = v.live
      ? v.source === "env"
        ? "On · using the server's settings (SHIPROCKET_* in .env). Saving here takes over from them."
        : "On · customers get a courier estimate on the quote page."
      : v.passwordUnreadable
        ? "Off · the saved password can't be read any more (the server's secret changed). Type it again."
        : v.source === "none"
          ? "Not set up · customers see “pickup or arranged over WhatsApp” instead of an estimate."
          : "Off · customers see “pickup or arranged over WhatsApp” instead of an estimate.";
    return [
      note(
        "Live courier prices on the quote page come from Shiprocket. You need a Shiprocket account with an API user (Shiprocket → Settings → API → Configure → Create an API user) — its email and password go here, not your own login.",
      ),
      h("p", { class: `hint ${v.live ? "hint-muted" : "hint-faint"}`, role: "status" }, status),
      checkbox("Show shipping estimates on the quote page", s.enabled, (on) => touch({ enabled: on })),
      h(
        "div",
        { class: "form-grid cols-3" },
        field(
          "API user email",
          textInput({ value: s.email, attrs: { type: "email", autocomplete: "off", maxlength: SHIPPING_EMAIL_MAX }, onInput: (x) => touch({ email: x }) }),
        ),
        field(
          "API user password",
          textInput({
            value: s.password,
            attrs: {
              type: "password",
              autocomplete: "new-password",
              maxlength: 200,
              placeholder: v.hasPassword ? (v.source === "env" ? "set on the server" : "saved · leave blank to keep") : "required",
            },
            onInput: (x) => touch({ password: x }),
          }),
        ),
        field(
          "Pickup pincode",
          textInput({ value: s.pincode, invalid: badPincode, class: "tabular", attrs: { inputmode: "numeric", maxlength: 6 }, onInput: (x) => touch({ pincode: x }) }),
        ),
      ),
      row(
        button("Save shipping", save, { disabled: !s.dirty || badPincode, busy: s.saving, busyText: "Checking with Shiprocket…" }),
        s.error
          ? hint(s.error, "danger", "alert")
          : s.dirty && !s.saving
            ? hint("Unsaved changes · a new login is checked with Shiprocket first")
            : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}

// ------------------------------------------------------------------ email

/** Where contact-form messages go, through Resend or any SMTP server.
 *  Secrets are write-only. */
export function mountMail(ed: Editor, initial: MailAdminView): void {
  const s = {
    view: initial,
    enabled: initial.enabled || initial.source === "none",
    provider: initial.provider as MailProvider,
    to: initial.to,
    from: initial.from,
    resendKey: "",
    host: initial.smtp.host,
    port: String(initial.smtp.port),
    secure: initial.smtp.secure,
    user: initial.smtp.user,
    pass: "",
    dirty: false,
    busy: null as "save" | "test" | null,
    message: null as { ok: boolean; text: string } | null,
  };
  const touch = (patch: Partial<typeof s>) => {
    Object.assign(s, patch, { dirty: true, message: null });
    setDirty(ed.name, true);
    render();
  };

  const save = async () => {
    s.busy = "save";
    s.message = null;
    render();
    const result = await api<MailAdminView>("/api/admin/mail", {
      method: "PUT",
      json: {
        enabled: s.enabled,
        provider: s.provider,
        to: s.to.trim(),
        from: s.from.trim(),
        resendKey: s.resendKey,
        smtp: { host: s.host.trim(), port: Number(s.port), secure: s.secure, user: s.user.trim(), pass: s.pass },
      },
    });
    s.busy = null;
    if (!result.ok || !result.data) s.message = { ok: false, text: messageOf(result, "Saving email settings failed.") };
    else {
      s.view = result.data;
      Object.assign(s, { resendKey: "", pass: "", dirty: false, message: { ok: true, text: "Saved. Send a test email to check it works." } });
      setDirty(ed.name, false);
    }
    render();
  };

  const test = async () => {
    s.busy = "test";
    s.message = null;
    render();
    const result = await api<{ to?: string }>("/api/admin/mail/test", { method: "POST" });
    s.busy = null;
    s.message = result.ok
      ? { ok: true, text: `Test email sent to ${String(result.data?.to ?? s.view.to)}. Check the inbox (and spam).` }
      : { ok: false, text: messageOf(result, "The test email failed.") };
    render();
  };

  const view = (): Child[] => {
    const v = s.view;
    ed.status(v.live ? "on" : "off");
    const port = Number(s.port);
    const badPort = !Number.isInteger(port) || port < 1 || port > 65535;
    const status = v.live
      ? v.source === "env"
        ? "On · using the server's settings (RESEND_API_KEY and MAIL_TO in .env). Saving here takes over from them."
        : `On · contact-form messages go to ${v.to}.`
      : v.secretUnreadable
        ? "Off · a saved password or key can't be read any more (the server's secret changed). Type it again."
        : v.source === "none"
          ? "Not set up · the contact page shows WhatsApp and your details instead of a form."
          : "Off · the contact page shows WhatsApp and your details instead of a form.";
    const secret = (has: boolean) => (has ? (v.source === "env" ? "set on the server" : "saved · leave blank to keep") : "required");
    const provider = (p: MailProvider, label: string) =>
      h("label", { class: "check" }, h("input", { type: "radio", name: "mail-provider", checked: s.provider === p, onchange: () => touch({ provider: p }) }), label);
    return [
      note(
        "Messages from the contact page are emailed to you. Send them through Resend (free tier; verify your domain there) or any SMTP server — a Gmail or Zoho app password works.",
      ),
      h("p", { class: `hint ${v.live ? "hint-muted" : "hint-faint"}`, role: "status" }, status),
      checkbox("Show the contact form and email its messages to me", s.enabled, (on) => touch({ enabled: on })),
      h("fieldset", { class: "fieldset" }, h("legend", { class: "legend-sm" }, "Send with"), h("div", { class: "check-row mt-2" }, provider("resend", "Resend"), provider("smtp", "SMTP server"))),
      h(
        "div",
        { class: "form-grid cols-2" },
        field("Send messages to", textInput({ value: s.to, attrs: { type: "email", maxlength: MAIL_FIELD_MAX.address }, onInput: (x) => touch({ to: x }) })),
        field("From", textInput({ value: s.from, attrs: { maxlength: MAIL_FIELD_MAX.from }, onInput: (x) => touch({ from: x }) }), "e.g. Shop name <hello@yourshop.in>"),
        s.provider === "resend"
          ? field(
              "Resend API key",
              textInput({
                value: s.resendKey,
                attrs: { type: "password", autocomplete: "new-password", maxlength: 200, placeholder: secret(v.hasResendKey) },
                onInput: (x) => touch({ resendKey: x }),
              }),
              undefined,
              "span-2",
            )
          : [
              field("SMTP server", textInput({ value: s.host, attrs: { maxlength: MAIL_FIELD_MAX.host, placeholder: "smtp.gmail.com" }, onInput: (x) => touch({ host: x }) })),
              h(
                "div",
                { class: "port-row" },
                field("Port", textInput({ value: s.port, invalid: badPort, class: "tabular", attrs: { inputmode: "numeric" }, onInput: (x) => touch({ port: x }) }), undefined, "port-field"),
                checkbox("TLS from the start (port 465)", s.secure, (on) => touch({ secure: on })),
              ),
              field("SMTP user", textInput({ value: s.user, attrs: { autocomplete: "off", maxlength: MAIL_FIELD_MAX.address }, onInput: (x) => touch({ user: x }) })),
              field(
                "SMTP password",
                textInput({
                  value: s.pass,
                  attrs: { type: "password", autocomplete: "new-password", maxlength: 500, placeholder: secret(v.hasSmtpPass) },
                  onInput: (x) => touch({ pass: x }),
                }),
              ),
            ],
      ),
      row(
        button("Save email", save, { disabled: !s.dirty || s.busy !== null || badPort, busy: s.busy === "save", busyText: "Saving…" }),
        button("Send test email", test, { ghost: true, disabled: s.dirty || s.busy !== null || !v.live, busy: s.busy === "test", busyText: "Sending…" }),
        s.message
          ? hint(s.message.text, s.message.ok ? "muted" : "danger", s.message.ok ? "status" : "alert")
          : s.dirty
            ? hint("Unsaved changes")
            : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}

// --------------------------------------------------------------- retention

type Counts = { uploads: number; finishedFiles: number };

function describe({ uploads, finishedFiles }: Counts): string {
  const parts = [];
  if (uploads > 0) parts.push(`${uploads} upload${uploads === 1 ? "" : "s"} never quoted`);
  if (finishedFiles > 0) parts.push(`the files of ${finishedFiles} finished quotation model${finishedFiles === 1 ? "" : "s"}`);
  return parts.join(" and ") || "nothing";
}

const daysIn = (text: string, b: { min: number; max: number }) => {
  const n = Number(text);
  return Number.isInteger(n) && n >= b.min && n <= b.max ? n : null;
};

/** How long customer files and finished quotations are kept, and a manual
 *  purge (files only: never a quotation, its PDF or anything still open). */
export function mountRetention(ed: Editor, initial: RetentionSettings, saved: boolean): void {
  const B = RETENTION_BOUNDS;
  const s = {
    uploadDays: String(initial.uploadRetentionDays),
    fileDays: String(initial.fileRetentionDays),
    keepQuotes: initial.quotationRetentionDays === null,
    quoteDays: String(initial.quotationRetentionDays ?? 90),
    saved,
    dirty: false,
    saving: false,
    error: null as string | null,
    purgeDays: "30",
    preview: null as { days: number; counts: Counts } | null,
    purging: null as "preview" | "run" | null,
    purgeMessage: null as { ok: boolean; text: string } | null,
  };
  const touch = (patch: Partial<typeof s>) => {
    Object.assign(s, patch, { dirty: true, error: null });
    setDirty(ed.name, true);
    render();
  };

  const save = async () => {
    const upload = daysIn(s.uploadDays, B.uploadRetentionDays);
    const files = daysIn(s.fileDays, B.fileRetentionDays);
    const quotes = s.keepQuotes ? null : daysIn(s.quoteDays, B.quotationRetentionDays);
    s.saving = true;
    s.error = null;
    render();
    const result = await api("/api/admin/retention", {
      method: "PUT",
      json: { uploadRetentionDays: upload, fileRetentionDays: files, quotationRetentionDays: quotes },
    });
    s.saving = false;
    if (!result.ok) s.error = messageOf(result, "Saving the clean-up policy failed.");
    else {
      Object.assign(s, { saved: true, dirty: false });
      setDirty(ed.name, false);
    }
    render();
  };

  const count = async (n: number): Promise<Counts | null> => {
    const result = await api<Counts>(`/api/admin/retention/purge?olderThanDays=${n}`);
    return result.ok && result.data ? { uploads: result.data.uploads, finishedFiles: result.data.finishedFiles } : null;
  };

  const runPreview = async (n: number) => {
    s.purging = "preview";
    s.purgeMessage = null;
    render();
    const counts = await count(n);
    s.purging = null;
    if (counts) s.preview = { days: n, counts };
    else s.purgeMessage = { ok: false, text: "Couldn't count the files." };
    render();
  };

  const runPurge = async () => {
    if (!s.preview) return;
    const { days: n, counts: before } = s.preview;
    if (!confirm(`Delete ${describe(before)} older than ${n} days? Quotations and their PDFs are kept. This can't be undone.`)) return;
    s.purging = "run";
    s.purgeMessage = null;
    render();
    const result = await api("/api/admin/retention/purge", { method: "POST", json: { olderThanDays: n } });
    if (!result.ok) {
      s.purging = null;
      s.purgeMessage = { ok: false, text: messageOf(result, "The purge couldn't start.") };
      render();
      return;
    }
    // The worker does the deleting; watch the counts fall.
    let after = before;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      const now = await count(n);
      if (!now) break;
      after = now;
      if (now.uploads === 0 && now.finishedFiles === 0) break;
    }
    s.preview = { days: n, counts: after };
    const removed = { uploads: before.uploads - after.uploads, finishedFiles: before.finishedFiles - after.finishedFiles };
    s.purgeMessage =
      removed.uploads + removed.finishedFiles > 0
        ? { ok: true, text: `Done: deleted ${describe(removed)}.` }
        : { ok: true, text: "Queued. The worker will finish it shortly; check again in a minute." };
    s.purging = null;
    render();
  };

  const daysInput = (value: string, invalid: boolean, label: string | null, onInput: (v: string) => void) =>
    textInput({ value, invalid, class: "input-num", attrs: { inputmode: "numeric", "aria-label": label }, onInput });

  const view = (): Child[] => {
    const upload = daysIn(s.uploadDays, B.uploadRetentionDays);
    const files = daysIn(s.fileDays, B.fileRetentionDays);
    const quotes = s.keepQuotes ? null : daysIn(s.quoteDays, B.quotationRetentionDays);
    const valid = upload !== null && files !== null && (s.keepQuotes || quotes !== null);
    const purgeN = daysIn(s.purgeDays, B.purgeOlderThanDays);
    const days = h("span", { class: "unit-days" }, "days");
    const total = s.preview ? s.preview.counts.uploads + s.preview.counts.finishedFiles : 0;
    return [
      h(
        "fieldset",
        { class: "fieldset stack-3" },
        legend("Keep, then delete automatically (every day)"),
        s.saved ? null : note("These are the server's defaults until you save your own."),
        h(
          "label",
          { class: "days-row" },
          h("span", { class: "days-label" }, "Uploads that never became a quotation"),
          daysInput(s.uploadDays, upload === null, null, (v) => touch({ uploadDays: v })),
          days.cloneNode(true),
        ),
        h(
          "label",
          { class: "days-row" },
          h("span", { class: "days-label" }, "Model files of finished quotations (after completed, delivered or cancelled)"),
          daysInput(s.fileDays, files === null, null, (v) => touch({ fileDays: v })),
          days.cloneNode(true),
        ),
        h(
          "div",
          { class: "days-row" },
          h("span", { class: "days-label" }, "Finished quotations themselves (record, PDF, customer details)"),
          h("label", { class: "check text-xs" }, h("input", { type: "checkbox", checked: s.keepQuotes, onchange: (e: Event) => touch({ keepQuotes: (e.target as HTMLInputElement).checked }) }), "keep for good"),
          s.keepQuotes
            ? h("span", { class: "days-spacer" })
            : [daysInput(s.quoteDays, quotes === null, "Finished quotations: days", (v) => touch({ quoteDays: v })), days.cloneNode(true)],
        ),
        row(
          button("Save clean-up policy", save, { disabled: !s.dirty || !valid, busy: s.saving, busyText: "Saving…" }),
          s.error
            ? hint(s.error, "danger", "alert")
            : !valid
              ? hint("Uploads 1–365 days, files 1–3650, quotations 7–3650 (or keep for good).", "danger")
              : s.dirty
                ? hint("Unsaved changes · the FAQ's privacy answer follows these too")
                : null,
        ),
      ),
      h(
        "fieldset",
        { class: "fieldset stack-3 divided" },
        legend("Purge now"),
        note(
          "Frees disk space at once: deletes uploads that never became a quotation and the model files of finished quotations, older than the days you pick. Quotations, their PDFs and anything still open are never touched.",
        ),
        h(
          "div",
          { class: "inline-row" },
          h("span", { class: "muted" }, "Older than"),
          daysInput(s.purgeDays, purgeN === null, "Purge files older than, in days", (v) => {
            Object.assign(s, { purgeDays: v, preview: null, purgeMessage: null });
            render();
          }),
          h("span", { class: "hint hint-faint" }, "days"),
          button("See what it would delete", () => purgeN !== null && void runPreview(purgeN), {
            ghost: true,
            disabled: purgeN === null || s.purging !== null,
            busy: s.purging === "preview",
            busyText: "Counting…",
          }),
        ),
        s.preview
          ? h(
              "div",
              { class: "inline-row" },
              h("span", { class: "muted" }, total === 0 ? `Nothing older than ${s.preview.days} days to delete.` : `Would delete ${describe(s.preview.counts)}.`),
              total > 0 ? button("Delete them now", () => void runPurge(), { ghost: true, cls: "danger", disabled: s.purging !== null, busy: s.purging === "run", busyText: "Deleting…" }) : null,
            )
          : null,
        s.purgeMessage ? h("p", { class: `hint ${s.purgeMessage.ok ? "hint-muted" : "hint-danger"}`, role: s.purgeMessage.ok ? "status" : "alert" }, s.purgeMessage.text) : null,
      ),
    ];
  };
  const render = renderer(ed.body, view);
}

// ------------------------------------------------------------------ backup

interface RestoreReport {
  restored: string[];
  skipped: { what: string; why: string }[];
  presetsQueued: number;
  secretsToReenter: string[];
}

/** How the file's sections read in the confirm step; mirrors BACKUP_SECTIONS
 *  in lib/settings-backup.ts (kept here so the page doesn't ship its schemas). */
const SECTION_LABELS: Record<string, string> = {
  pricing: "Rates",
  catalogAvailability: "Catalog, colours and your own materials",
  materialHelper: "Material helper",
  siteProfile: "Shop profile",
  faq: "FAQ",
  tax: "GST",
  retention: "File clean-up",
  shipping: "Shipping",
  mail: "Email",
};

const backupDate = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** Every setting the shop has saved and its live slicer presets, as one file
 *  to download before a reinstall and restore after. No secrets in it. */
export function mountBackup(ed: Editor): void {
  const s = { busy: false, error: null as string | null, report: null as RestoreReport | null };
  const input = h("input", { type: "file", accept: "application/json,.json", hidden: true, "aria-label": "Settings backup file" });
  // Outside the re-rendered body, so a re-render can't drop the chosen file.
  ed.details.append(input);

  const restore = async (file: File) => {
    s.error = null;
    s.report = null;
    let text: string;
    let parsed: { sections?: Record<string, unknown>; presets?: unknown[]; exportedAt?: string } | null;
    try {
      text = await file.text();
      parsed = JSON.parse(text);
    } catch {
      s.error = "That file isn't a settings backup (it isn't JSON).";
      render();
      return;
    }
    const sections = Object.keys(parsed?.sections ?? {}).map((k) => SECTION_LABELS[k] ?? k);
    const presets = Array.isArray(parsed?.presets) ? parsed.presets.length : 0;
    const made = parsed?.exportedAt && !Number.isNaN(Date.parse(parsed.exportedAt)) ? ` made ${backupDate.format(new Date(parsed.exportedAt))}` : "";
    const what = [...sections, ...(presets > 0 ? [`${presets} slicer preset${presets === 1 ? "" : "s"} (test-sliced again before they go live)`] : [])];
    if (what.length === 0) {
      s.error = "That backup has no settings in it.";
      render();
      return;
    }
    if (!confirm(`Restore the backup${made}? This replaces this shop's:\n\n• ${what.join("\n• ")}\n\nQuotations and uploads aren't touched.`)) return;
    s.busy = true;
    render();
    const result = await api<RestoreReport>("/api/admin/backup", { method: "PUT", body: text, type: "application/json" });
    s.busy = false;
    if (!result.ok || !result.data) {
      s.error = result.data?.error?.message ?? (result.status === 413 ? "That file is too large to be a settings backup." : "Restoring failed.");
    } else {
      s.report = result.data;
    }
    render();
  };
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.value = "";
    if (file) void restore(file);
  });

  const view = (): Child[] => [
    note(
      "One file with everything you've set up here: rates, catalog and colours, your own materials and their OrcaSlicer presets, the material helper, shop profile, FAQ, GST, file clean-up, shipping and email. Download it before reinstalling or moving the shop, then restore it once you're signed in again. Passwords and API keys are never in the file — you'll re-enter those. Quotations and uploads aren't included; they're in the database backup.",
    ),
    row(
      h("a", { href: "/api/admin/backup", download: true, class: "btn-pill btn-sm" }, iconEl("download", "icon-sm", 1.8), "Download backup"),
      button("Restore from file…", () => input.click(), { ghost: true, icon: "upload", busy: s.busy, busyText: "Restoring…" }),
    ),
    s.error ? h("p", { class: "hint hint-danger", role: "alert" }, s.error) : null,
    s.report
      ? h(
          "div",
          { class: "report", role: "status" },
          h("p", { class: "report-head" }, `Restored${s.report.restored.length > 0 ? `: ${s.report.restored.join(", ")}` : " nothing"}.`),
          s.report.presetsQueued > 0
            ? h(
                "p",
                null,
                `${s.report.presetsQueued} slicer preset${s.report.presetsQueued === 1 ? " is" : "s are"} being test-sliced; each goes live when its test passes (Filament → Your own materials shows progress).`,
              )
            : null,
          s.report.secretsToReenter.length > 0 ? h("p", null, `Enter again: ${s.report.secretsToReenter.join("; ")}.`) : null,
          s.report.skipped.map((k) => h("p", null, `Skipped ${k.what}: ${k.why}.`)),
        )
      : null,
  ];
  const render = renderer(ed.body, view);
}
