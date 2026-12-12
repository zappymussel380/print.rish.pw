/**
 * Settings → Backup & restore: the whole shop as one bundle, or part by part
 * (each settings section, the slicer presets, server settings, the database,
 * the customer files). Mirrors lib/backup.ts; the server re-checks everything.
 */
import { currentBoot, waitForRestart } from "./server";
import { api, button, checkbox, h, messageOf, note, renderer, row, textInput, type Child, type Editor } from "./kit";

type Part = "settings" | "presets" | "server" | "database" | "files";
const PARTS: Part[] = ["settings", "presets", "server", "database", "files"];
const SENSITIVE: Part[] = ["database", "files"];

/** How sections read here; mirrors BACKUP_SECTIONS in lib/settings-backup.ts. */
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

const PART_LABEL: Record<Part, string> = {
  settings: "Settings",
  presets: "Slicer presets",
  server: "Server settings",
  database: "Database",
  files: "Customer files",
};

const backupDate = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

interface Summary {
  sections: { key: string; saved: boolean }[];
  presets: number;
  database: { bytes: number };
  files: { count: number; bytes: number };
}

interface RestoreStatus {
  state: "idle" | "queued" | "running" | "done" | "failed";
  at?: string;
  message?: string;
}

interface SettingsReport {
  restored: string[];
  skipped: { what: string; why: string }[];
  presetsQueued: number;
  secretsToReenter: string[];
}

interface Report {
  settings: SettingsReport | null;
  server: { restored: boolean; skipped: string | null };
  files: { restored: number; unchanged: number; skipped: number } | null;
  databaseQueued: boolean;
}

/** What a chosen restore file turned out to be. */
type Incoming =
  | { kind: "settings"; file: File; made: string; sections: string[]; presets: number }
  | { kind: "server"; file: File; made: string }
  | { kind: "database"; file: File }
  | { kind: "archive"; file: File; made: string; parts: Part[]; sections: string[]; presets: number; files: number; dbBytes: number };

const size = (bytes: number) =>
  bytes === 0
    ? "0 KB"
    : bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : bytes >= 1024 ** 2
      ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const madeOn = (iso: unknown) => (typeof iso === "string" && !Number.isNaN(Date.parse(iso)) ? backupDate.format(new Date(iso)) : "");

// ------------------------------------------------------------ reading files

const decoder = new TextDecoder();
const tarField = (block: Uint8Array, at: number, len: number) => {
  const part = block.subarray(at, at + len);
  const end = part.indexOf(0);
  return decoder.decode(end === -1 ? part : part.subarray(0, end));
};

/** What a chosen file is: a .tar bundle (its manifest, read from the first
 *  few kilobytes), a database, or one of the JSON backups. A string = why not. */
export async function inspectBackupFile(file: File): Promise<Incoming | string> {
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  if (decoder.decode(head.subarray(0, 16)) === "SQLite format 3\0") return { kind: "database", file };
  if (head.length === 512 && tarField(head, 257, 5) === "ustar") {
    if (tarField(head, 0, 100) !== "manifest.json") return "That archive isn't a backup bundle from this shop.";
    const length = parseInt(tarField(head, 124, 12).trim() || "0", 8);
    if (!(length > 0 && length < 64 * 1024)) return "That backup bundle's contents list is damaged.";
    try {
      const m = JSON.parse(await file.slice(512, 512 + length).text()) as {
        format?: string;
        createdAt?: string;
        parts?: string[];
        sections?: string[];
        presets?: number;
        files?: { count: number } | null;
        database?: { bytes: number } | null;
      };
      if (m.format !== "print-farm-backup") return "That archive isn't a backup bundle from this shop.";
      return {
        kind: "archive",
        file,
        made: madeOn(m.createdAt),
        parts: PARTS.filter((p) => m.parts?.includes(p)),
        sections: (m.sections ?? []).filter((k) => k in SECTION_LABELS),
        presets: m.presets ?? 0,
        files: m.files?.count ?? 0,
        dbBytes: m.database?.bytes ?? 0,
      };
    } catch {
      return "That backup bundle's contents list is damaged.";
    }
  }
  if (file.size > 8 * 1024 * 1024) return "That file isn't a backup from this shop.";
  try {
    const json = JSON.parse(await file.text()) as { format?: string; exportedAt?: string; sections?: Record<string, unknown>; presets?: unknown[] };
    if (json.format === "print-shop-settings") {
      return {
        kind: "settings",
        file,
        made: madeOn(json.exportedAt),
        sections: Object.keys(json.sections ?? {}).filter((k) => k in SECTION_LABELS),
        presets: Array.isArray(json.presets) ? json.presets.length : 0,
      };
    }
    if (json.format === "print-farm-server-settings") return { kind: "server", file, made: madeOn(json.exportedAt) };
  } catch {
    // not JSON
  }
  return "That file isn't a backup from this shop.";
}

type UploadResult = { status: number; data: (Report & { error?: { message?: string } }) | null };

/** PUT a file with upload progress (fetch can't report it). The browser
 *  streams the File from disk; it's never read into memory here. */
function upload(url: string, file: File, onProgress: (fraction: number) => void): Promise<UploadResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // nginx's own error pages aren't JSON
      }
      resolve({ status: xhr.status, data });
    };
    xhr.onerror = () => resolve({ status: 0, data: null });
    xhr.send(file);
  });
}

// --------------------------------------------------------------------- view

export function mountBackup(ed: Editor): void {
  const s = {
    summary: null as Summary | null,
    loadError: null as string | null,
    // Download choices.
    pick: new Set<string>(PARTS),
    sections: new Set<string>(Object.keys(SECTION_LABELS)),
    // The admin password entered again: valid until (ms).
    unlockedUntil: 0,
    password: "",
    unlocking: false,
    unlockError: null as string | null,
    // Restore.
    incoming: null as Incoming | null,
    restorePick: new Set<string>(),
    restoreSections: new Set<string>(),
    restorePresets: true,
    busy: false,
    progress: 0,
    phase: "",
    error: null as string | null,
    report: null as Report | null,
    dbResult: null as RestoreStatus | null,
  };

  const input = h("input", {
    type: "file",
    accept: ".tar,.sqlite,.json,application/json,application/x-tar",
    hidden: true,
    "aria-label": "Backup file",
  });
  // Outside the re-rendered body, so a re-render can't drop the chosen file.
  ed.details.append(input);

  const unlocked = () => Date.now() < s.unlockedUntil - 5000;
  const sensitive = (parts: Iterable<string>) => [...parts].some((p) => SENSITIVE.includes(p as Part));
  const needsUnlock = (parts: Iterable<string>) => sensitive(parts) && !unlocked();

  const load = async () => {
    const result = await api<{ summary: Summary; status: RestoreStatus; unlocked: boolean }>("/api/admin/backup/summary");
    if (!result.ok || !result.data) {
      s.loadError = messageOf(result, "Couldn't read what there is to back up.");
    } else {
      s.summary = result.data.summary;
      s.loadError = null;
      if (result.data.unlocked && !unlocked()) s.unlockedUntil = Date.now() + 10 * 60_000;
      if (!result.data.unlocked) s.unlockedUntil = 0;
      if (result.data.status.state === "failed" && !s.dbResult) s.dbResult = result.data.status;
    }
    render();
  };

  const unlock = async () => {
    if (!s.password) {
      s.unlockError = "Enter the admin password.";
      render();
      return;
    }
    s.unlocking = true;
    s.unlockError = null;
    render();
    const result = await api<{ expiresInSeconds: number }>("/api/admin/backup/unlock", { method: "POST", json: { password: s.password } });
    s.unlocking = false;
    if (result.ok && result.data) {
      s.unlockedUntil = Date.now() + result.data.expiresInSeconds * 1000;
      s.password = "";
    } else {
      s.unlockError = messageOf(result, "That didn't work.");
    }
    render();
  };

  const download = (parts: Part[]) => {
    if (parts.length === 0) return;
    const query = new URLSearchParams({ parts: parts.join(",") });
    if (parts.includes("settings") && s.sections.size < Object.keys(SECTION_LABELS).length) {
      query.set("sections", [...s.sections].join(",") || "none");
    }
    // A plain navigation: the browser streams the download straight to disk.
    location.assign(`/api/admin/backup/download?${query}`);
  };

  const choose = async (file: File) => {
    s.error = null;
    s.report = null;
    s.dbResult = null;
    const found = await inspectBackupFile(file);
    if (typeof found === "string") {
      s.incoming = null;
      s.error = found;
    } else {
      s.incoming = found;
      s.restorePick = new Set(
        found.kind === "archive" ? found.parts : found.kind === "database" ? ["database"] : found.kind === "server" ? ["server"] : ["settings"],
      );
      // The database carries the settings and presets: it's that or them.
      if (found.kind === "archive" && found.parts.includes("database")) {
        s.restorePick.delete("settings");
        s.restorePick.delete("presets");
      }
      s.restoreSections = new Set(found.kind === "settings" || found.kind === "archive" ? found.sections : []);
      s.restorePresets = true;
    }
    render();
  };
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.value = "";
    if (file) void choose(file);
  });

  /** The confirm step's list of what gets replaced. */
  const replaces = (inc: Incoming): string[] => {
    const out: string[] = [];
    const pick = s.restorePick;
    if (pick.has("database")) {
      out.push(
        "The whole database: quotations, customers, every setting and preset, and the admin password (it becomes the one saved in that backup). The current database is kept in data/backups.",
      );
    }
    if (pick.has("settings")) out.push(...[...s.restoreSections].map((k) => SECTION_LABELS[k] ?? k));
    if (inc.kind === "settings" ? s.restorePresets && inc.presets > 0 : pick.has("presets")) {
      out.push("Slicer presets (test-sliced again before they go live)");
    }
    if (pick.has("server")) out.push("Server settings (web address, reverse proxy, printer); the shop restarts to apply them");
    if (pick.has("files")) {
      out.push("Customer files: models, thumbnails, quotation PDFs and showcase photos are added, and ones with the same name overwritten. None are deleted.");
    }
    return out;
  };

  const restore = async () => {
    const inc = s.incoming;
    if (!inc) return;
    const what = replaces(inc);
    if (what.length === 0) {
      s.error = "Choose something to restore.";
      render();
      return;
    }
    if (needsUnlock(s.restorePick)) {
      s.error = "Enter the admin password first.";
      render();
      return;
    }
    if (!confirm(`Restore from ${inc.file.name}? This replaces:\n\n• ${what.join("\n• ")}`)) return;
    s.busy = true;
    s.error = null;
    s.progress = 0;
    s.phase = "Uploading…";
    render();
    const query = new URLSearchParams({ kind: inc.kind });
    if (inc.kind === "archive") query.set("parts", [...s.restorePick].join(","));
    if (inc.kind === "archive" || inc.kind === "settings") query.set("sections", [...s.restoreSections].join(",") || "none");
    if (inc.kind === "settings") query.set("presets", s.restorePresets ? "1" : "0");
    const restarts = s.restorePick.has("database") || s.restorePick.has("server");
    const before = restarts ? await currentBoot() : null;
    const result = await upload(`/api/admin/backup/restore?${query}`, inc.file, (f) => {
      s.progress = f;
      s.phase = f < 1 ? `Uploading… ${Math.floor(f * 100)}%` : "Restoring…";
      render();
    });
    if (result.status !== 200 || !result.data) {
      s.busy = false;
      s.phase = "";
      s.error =
        result.data?.error?.message ??
        (result.status === 413
          ? "That file is larger than a restore accepts (10 GB)."
          : result.status === 0
            ? "The upload was cut off. Check the connection and try again."
            : "Restoring failed.");
      render();
      return;
    }
    s.report = result.data;
    s.incoming = null;
    if (result.data.databaseQueued || result.data.server.restored) {
      s.phase = "The shop is restarting with the restored data…";
      render();
      const back = await waitForRestart(before, 15 * 60_000);
      if (result.data.databaseQueued) {
        const status = await api<RestoreStatus>("/api/admin/backup/status");
        s.dbResult =
          status.ok && status.data && status.data.state !== "idle"
            ? status.data
            : { state: back ? "done" : "failed", message: back ? "" : "The shop didn't come back in time; see the container's log." };
      }
    }
    s.busy = false;
    s.phase = "";
    await load();
  };

  // -------------------------------------------------------------- pieces

  const toggle = (set: Set<string>, key: string, on: boolean) => {
    if (on) set.add(key);
    else set.delete(key);
    render();
  };

  const unlockBox = (why: string): Child =>
    unlocked()
      ? h("p", { class: "hint hint-muted" }, "Password entered: the database and customer files are unlocked for 15 minutes.")
      : h(
          "div",
          { class: "backup-unlock" },
          h("p", { class: "hint hint-muted" }, why),
          row(
            textInput({
              value: s.password,
              onInput: (v) => (s.password = v),
              attrs: {
                type: "password",
                autocomplete: "current-password",
                "aria-label": "Admin password",
                placeholder: "Admin password",
                onkeydown: (e: KeyboardEvent) => {
                  if (e.key === "Enter") void unlock();
                },
              },
            }),
            button("Unlock", () => void unlock(), { busy: s.unlocking, busyText: "Checking…", icon: "lock" }),
          ),
          s.unlockError ? h("p", { class: "hint hint-danger", role: "alert" }, s.unlockError) : null,
        );

  const partLine = (p: Part, sum: Summary): string => {
    switch (p) {
      case "settings":
        return `${PART_LABEL.settings}: ${sum.sections.filter((x) => x.saved).length} of ${sum.sections.length} sections saved`;
      case "presets":
        return `${PART_LABEL.presets}: ${plural(sum.presets, "uploaded preset")}`;
      case "server":
        return `${PART_LABEL.server}: web address, reverse proxy, printer`;
      case "database":
        return `${PART_LABEL.database}: quotations, customers, the slice cache and all of the above (${size(sum.database.bytes)})`;
      case "files":
        return `${PART_LABEL.files}: ${plural(sum.files.count, "file")}, ${size(sum.files.bytes)}`;
    }
  };

  const sectionBoxes = (keys: string[], chosen: Set<string>, sum: Summary | null): Child =>
    h(
      "div",
      { class: "backup-sections" },
      keys.map((key) =>
        checkbox(
          `${SECTION_LABELS[key] ?? key}${sum && !sum.sections.find((x) => x.key === key)?.saved ? " (not set yet)" : ""}`,
          chosen.has(key),
          (on) => toggle(chosen, key, on),
        ),
      ),
    );

  const backupView = (sum: Summary): Child[] => {
    const picked = PARTS.filter((p) => s.pick.has(p));
    const one = picked.length === 1 ? picked[0]! : null;
    const format = one === "settings" || one === "presets" || one === "server" ? ".json" : one === "database" ? ".sqlite" : ".tar";
    const label =
      picked.length === PARTS.length ? "Download everything (.tar)" : `Download ${one ? PART_LABEL[one].toLowerCase() : "selected"} (${format})`;
    return [
      h("h3", { class: "backup-head" }, "Back up"),
      note(
        "Several parts download as one .tar bundle; one part alone downloads in its own format. Passwords and API keys are never in a backup. Keep backups somewhere safe: the database and files hold customers' details.",
      ),
      h(
        "div",
        { class: "backup-parts" },
        PARTS.map((p) => [
          checkbox(partLine(p, sum), s.pick.has(p), (on) => toggle(s.pick, p, on)),
          p === "settings" && s.pick.has("settings") ? sectionBoxes(Object.keys(SECTION_LABELS), s.sections, sum) : null,
        ]),
      ),
      sensitive(picked) ? unlockBox("The database and customer files hold customers' details: enter the admin password again to download them.") : null,
      row(
        button(label, () => download(picked), {
          icon: "download",
          disabled: picked.length === 0 || needsUnlock(picked) || (one === "settings" && s.sections.size === 0),
        }),
        picked.length < PARTS.length
          ? button(
              "Select everything",
              () => {
                s.pick = new Set(PARTS);
                s.sections = new Set(Object.keys(SECTION_LABELS));
                render();
              },
              { ghost: true },
            )
          : null,
      ),
    ];
  };

  const incomingView = (inc: Incoming): Child[] => {
    const made = "made" in inc && inc.made ? `, made ${inc.made}` : "";
    const rows: Child[] = [h("p", { class: "report-head" }, `${inc.file.name} (${size(inc.file.size)}${made})`)];
    if (inc.kind === "archive") {
      rows.push(note("A backup bundle. Choose what to put back:"));
      for (const p of inc.parts) {
        const blocked = (p === "settings" || p === "presets") && s.restorePick.has("database");
        const detail =
          p === "settings"
            ? ` (${plural(inc.sections.length, "section")})`
            : p === "presets"
              ? ` (${plural(inc.presets, "preset")})`
              : p === "files"
                ? ` (${plural(inc.files, "file")})`
                : p === "database"
                  ? ` (${size(inc.dbBytes)})`
                  : "";
        rows.push(
          checkbox(
            `${PART_LABEL[p]}${detail}${blocked ? ": comes with the database" : ""}`,
            s.restorePick.has(p) && !blocked,
            (on) => toggle(s.restorePick, p, on),
            { disabled: blocked },
          ),
        );
        if (p === "settings" && s.restorePick.has("settings") && !blocked) rows.push(sectionBoxes(inc.sections, s.restoreSections, null));
      }
    } else if (inc.kind === "settings") {
      rows.push(note("A settings backup. Choose what to put back:"));
      rows.push(sectionBoxes(inc.sections, s.restoreSections, null));
      if (inc.presets > 0) {
        rows.push(
          checkbox(`Slicer presets (${inc.presets})`, s.restorePresets, (on) => {
            s.restorePresets = on;
            render();
          }),
        );
      }
    } else if (inc.kind === "server") {
      rows.push(note("A server-settings backup: web address, reverse proxy and printer. The shop restarts to apply them."));
    } else {
      rows.push(
        note(
          "A database backup. Restoring it replaces every quotation, customer, setting and preset, and the admin password becomes the one saved in it. The shop restarts for about half a minute; the current database is kept in data/backups.",
        ),
      );
    }
    return [
      h("div", { class: "report" }, ...rows),
      sensitive(s.restorePick) ? unlockBox("Restoring the database or customer files needs the admin password again.") : null,
      row(
        button("Restore", () => void restore(), {
          icon: "upload",
          busy: s.busy,
          busyText: s.phase || "Restoring…",
          disabled: needsUnlock(s.restorePick),
        }),
        button(
          "Cancel",
          () => {
            s.incoming = null;
            render();
          },
          { ghost: true, disabled: s.busy },
        ),
      ),
      s.busy && s.progress > 0 && s.progress < 1 ? h("progress", { class: "backup-progress", max: 1, value: s.progress }) : null,
    ];
  };

  const reportView = (r: Report): Child => {
    const lines: Child[] = [];
    if (r.settings) {
      lines.push(h("p", null, `Settings restored: ${r.settings.restored.length ? r.settings.restored.join(", ") : "none"}.`));
      if (r.settings.presetsQueued > 0) {
        lines.push(
          h("p", null, `${plural(r.settings.presetsQueued, "slicer preset")} being test-sliced; each goes live when its test passes (Filament shows progress).`),
        );
      }
      if (r.settings.secretsToReenter.length) lines.push(h("p", null, `Enter again: ${r.settings.secretsToReenter.join("; ")}.`));
      for (const k of r.settings.skipped) lines.push(h("p", null, `Skipped ${k.what}: ${k.why}.`));
    }
    if (r.server.restored) lines.push(h("p", null, "Server settings restored."));
    if (r.server.skipped) lines.push(h("p", null, `Server settings: ${r.server.skipped}.`));
    if (r.files) {
      const extra = [
        r.files.unchanged ? `${r.files.unchanged} already here` : "",
        r.files.skipped ? `${r.files.skipped} skipped (not a file this shop makes)` : "",
      ].filter(Boolean);
      lines.push(h("p", null, `Files: ${plural(r.files.restored, "file")} restored${extra.length ? `, ${extra.join(", ")}` : ""}.`));
    }
    if (s.dbResult) {
      lines.push(
        h(
          "p",
          { class: s.dbResult.state === "failed" ? "hint-danger" : null },
          s.dbResult.state === "done" ? "The database was restored and the shop restarted." : (s.dbResult.message || "The database restore didn't finish."),
        ),
      );
    }
    return h("div", { class: "report", role: "status" }, h("p", { class: "report-head" }, "Restore finished."), ...lines);
  };

  const view = (): Child[] => {
    if (s.loadError) {
      return [h("p", { class: "hint hint-danger", role: "alert" }, s.loadError), row(button("Try again", () => void load(), { ghost: true }))];
    }
    if (!s.summary) return [note("Reading what there is to back up…")];
    return [
      ...backupView(s.summary),
      h("h3", { class: "backup-head" }, "Restore"),
      note(
        "Choose a file downloaded here: a bundle (.tar), a database (.sqlite, also from print-farm backup), or a settings or server-settings file (.json). You'll see what's in it and choose what to put back before anything changes.",
      ),
      s.incoming ? null : row(button("Choose a backup file…", () => input.click(), { ghost: true, icon: "upload", disabled: s.busy })),
      s.incoming ? incomingView(s.incoming) : null,
      s.busy && !s.incoming ? h("p", { class: "hint hint-muted", role: "status" }, s.phase) : null,
      s.error ? h("p", { class: "hint hint-danger", role: "alert" }, s.error) : null,
      s.report && !s.busy ? reportView(s.report) : null,
      !s.report && s.dbResult?.state === "failed"
        ? h("p", { class: "hint hint-danger", role: "alert" }, `The last database restore failed: ${s.dbResult.message ?? ""}`)
        : null,
    ];
  };
  const render = renderer(ed.body, view);
  void load();
}
