/**
 * Admin → Recent prints: the public showcase.
 *
 * Uploading and describing are two steps on purpose: each photo is POSTed on
 * its own and comes back with the id that addresses it on disk, then the whole
 * ordered list — captions, materials, order — is PUT as one payload, so
 * ordering and deletion are a single write and a photo is never half-described.
 */
import {
  MATERIAL_IDS,
  MAX_CAPTION_LENGTH,
  MAX_SHOWCASE_PHOTO_BYTES,
  isCustomMaterial,
  materialName,
  type CustomMaterialNames,
  type RecentPrint,
} from "@print/shared";
import { api, button, h, hint, iconButton, iconEl, renderer, setDirty, textInput, type Child, type Editor } from "./kit";
import { shrinkPhoto } from "./shrink-photo";

/** An entry plus what only the editor knows about it. `previewUrl` is a local
 *  object URL for a photo uploaded in this session: /api/showcase/:id/photo
 *  serves only ids already published, so a fresh one has no server URL yet. */
type EditorPrint = RecentPrint & { previewUrl?: string; saved?: boolean };
const MAX_PHOTO_MB = Math.round(MAX_SHOWCASE_PHOTO_BYTES / 1024 / 1024);

export function mountShowcase(ed: Editor, prints: RecentPrint[], materialNames: CustomMaterialNames): void {
  const s = {
    items: prints.map((p): EditorPrint => ({ ...p, saved: true })),
    dirty: false,
    busy: "idle" as "idle" | "uploading" | "saving",
    error: null as string | null,
  };
  const touch = () => {
    s.dirty = true;
    setDirty(ed.name, true);
    render();
  };

  const input = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp", multiple: true, class: "sr-only", id: "showcase-photo", "aria-label": "Showcase photos" });
  const zoneTitle = h("p", { class: "zone-title" });
  const zoneIcon = h("span", { class: "zone-icon" });
  // Click- and keyboard-operable, so dragging is an addition, not the only way in.
  const zone = h(
    "div",
    { class: "photo-zone", role: "button", tabindex: 0, "aria-label": "Add showcase photos" },
    zoneIcon,
    zoneTitle,
    h("p", { class: "hint hint-faint" }, `JPEG, PNG or WebP, up to ${MAX_PHOTO_MB} MB each. Several at once is fine. Photos are resized and saved as WebP, and location and camera data are stripped on upload.`),
  );
  const list = h("div", { class: "stack-4" });
  ed.body.replaceChildren(input, zone, list);

  let dragging = false;
  const paintZone = () => {
    const uploading = s.busy === "uploading";
    zone.setAttribute("aria-disabled", String(s.busy !== "idle"));
    zone.classList.toggle("dragging", dragging);
    zoneIcon.replaceChildren(uploading ? iconEl("loader", "icon spin accent", 2) : iconEl("imagePlus", "icon accent", 1.65));
    zoneTitle.textContent = uploading ? "Uploading…" : dragging ? "Drop to add" : "Drop photos here, or click to choose";
  };
  const pick = () => s.busy === "idle" && input.click();
  zone.addEventListener("click", pick);
  zone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pick();
    }
  });
  zone.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (s.busy === "idle" && !dragging) {
      dragging = true;
      paintZone();
    }
  });
  zone.addEventListener("dragleave", () => {
    dragging = false;
    paintZone();
  });
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    dragging = false;
    paintZone();
    if (e.dataTransfer?.files.length) void accept(e.dataTransfer.files);
  });
  input.addEventListener("change", () => {
    if (input.files?.length) void accept(input.files);
  });

  /** Upload one photo; an error string, or null. */
  const uploadOne = async (original: File): Promise<string | null> => {
    const file = await shrinkPhoto(original);
    // Checked here as well as on the server: an instant, specific answer.
    if (file.size > MAX_SHOWCASE_PHOTO_BYTES) {
      return `${file.name} is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is ${MAX_PHOTO_MB} MB.`;
    }
    const result = await api<{ id?: string; photoExt?: RecentPrint["photoExt"] }>("/api/admin/showcase", { method: "POST", body: file, type: file.type });
    if (result.status === 0) return `${file.name} could not be sent — check the connection.`;
    const id = result.data?.id;
    const photoExt = result.data?.photoExt;
    if (!result.ok || !id || !photoExt) {
      // A rejection from the proxy has an HTML body and no message to show.
      return (
        result.data?.error?.message ??
        (result.status === 413 ? `${file.name} was rejected as too large. The limit is ${MAX_PHOTO_MB} MB.` : `${file.name} failed to upload (HTTP ${result.status}).`)
      );
    }
    s.items.unshift({
      id,
      previewUrl: URL.createObjectURL(file),
      saved: false,
      caption: file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").slice(0, MAX_CAPTION_LENGTH),
      material: "PLA",
      photoExt,
      createdAt: new Date().toISOString(),
    });
    touch();
    return null;
  };

  /** One at a time: one admin on one connection gains nothing from
   *  concurrency, and a partial failure is easier to report. */
  const accept = async (files: FileList) => {
    const chosen = Array.from(files).filter((f) => f.size > 0);
    if (chosen.length === 0) return;
    s.busy = "uploading";
    s.error = null;
    render();
    const problems: string[] = [];
    try {
      for (const file of chosen) {
        const problem = await uploadOne(file);
        if (problem) problems.push(problem);
      }
    } finally {
      s.busy = "idle";
      input.value = "";
    }
    // Report every failure, not just the first.
    if (problems.length) s.error = problems.join(" ");
    render();
  };

  const save = async () => {
    s.busy = "saving";
    s.error = null;
    render();
    const result = await api<{ prints: RecentPrint[] }>("/api/admin/showcase", {
      method: "PUT",
      json: { prints: s.items.map(({ id, caption, material, colour, photoExt, createdAt }) => ({ id, caption, material, colour, photoExt, createdAt })) },
    });
    s.busy = "idle";
    if (!result.ok || !result.data?.prints) s.error = "Saving the showcase failed.";
    else {
      // Take the server's normalized list back: an entry it dropped must
      // disappear here too. Keep the local previews (already decoded).
      const before = s.items;
      s.items = result.data.prints.map((p) => {
        const previous = before.find((i) => i.id === p.id);
        return { ...p, saved: true, ...(previous?.previewUrl ? { previewUrl: previous.previewUrl } : {}) };
      });
      s.dirty = false;
      setDirty(ed.name, false);
    }
    render();
  };

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= s.items.length) return;
    const [entry] = s.items.splice(index, 1);
    s.items.splice(target, 0, entry!);
    touch();
  };

  const view = (): Child[] => {
    paintZone();
    ed.status(`${s.items.length} shown`);
    return [
      s.error ? h("p", { class: "hint hint-danger", role: "alert" }, s.error) : null,
      s.items.length === 0
        ? h("p", { class: "text-sm muted" }, "Nothing published yet. Add a photo to start the homepage showcase.")
        : // The list only grows, so it scrolls rather than pushing Save off the page.
          h(
            "ul",
            { class: "showcase-list", "data-scroll": true },
            s.items.map((item, index) =>
              h(
                "li",
                { class: "showcase-row" },
                h("img", {
                  src: item.previewUrl ?? `/api/showcase/${item.id}/photo`,
                  alt: item.caption ? `Preview of ${item.caption}` : "Uploaded photo",
                  width: 72,
                  height: 72,
                  class: "showcase-thumb",
                }),
                h(
                  "div",
                  { class: "showcase-fields" },
                  textInput({
                    value: item.caption,
                    class: "caption-input",
                    attrs: { maxlength: MAX_CAPTION_LENGTH, placeholder: "What is it?", "aria-label": "Caption", "data-k": `c-${item.id}` },
                    onInput: (v) => {
                      item.caption = v;
                      touch();
                    },
                  }),
                  h(
                    "select",
                    {
                      class: "input-base input-sm input-auto",
                      "aria-label": "Material",
                      "data-k": `m-${item.id}`,
                      onchange: (e: Event) => {
                        item.material = (e.target as HTMLSelectElement).value as RecentPrint["material"];
                        touch();
                      },
                    },
                    MATERIAL_IDS.filter((id) => !isCustomMaterial(id) || materialNames[id] || id === item.material).map((id) =>
                      h("option", { value: id, selected: id === item.material }, materialName(id, materialNames)),
                    ),
                  ),
                  textInput({
                    value: item.colour ?? "",
                    class: "colour-input",
                    attrs: { maxlength: MAX_CAPTION_LENGTH, placeholder: "Colour", "aria-label": "Colour", "data-k": `o-${item.id}` },
                    onInput: (v) => {
                      item.colour = v;
                      touch();
                    },
                  }),
                ),
                item.saved === false ? h("span", { class: "chip chip-accent self-center", title: "Not saved yet — click Save showcase" }, "Unsaved") : null,
                h(
                  "div",
                  { class: "row-actions" },
                  iconButton("arrowUp", "Move up", () => move(index, -1), { disabled: index === 0 }),
                  iconButton("arrowDown", "Move down", () => move(index, 1), { disabled: index === s.items.length - 1 }),
                  iconButton(
                    "trash",
                    `Remove ${item.caption || "photo"}`,
                    () => {
                      s.items.splice(index, 1);
                      touch();
                    },
                    { danger: true },
                  ),
                ),
              ),
            ),
          ),
      h(
        "div",
        { class: "editor-actions divided" },
        button("Save showcase", () => void save(), { disabled: !s.dirty || s.busy !== "idle", busy: s.busy === "saving", busyText: "Saving…" }),
        s.dirty ? hint("Unsaved changes", "muted") : null,
      ),
    ];
  };
  const render = renderer(list, view);
}
