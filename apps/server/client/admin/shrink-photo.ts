/**
 * Shrink a showcase photo in the admin's browser and re-encode it as WebP
 * before it is uploaded.
 *
 * Phone photos arrive at 1440×2560 and 250–600 KB, while the homepage grid
 * shows them at most 800 CSS px wide. The server has no image library on
 * purpose (see lib/image-sanitize.ts), so the browser, which already decodes
 * the photo for its preview, does the resize and the encode. WebP keeps
 * transparency and is a third smaller than JPEG at the same quality.
 *
 * Every photo is re-encoded, which also bakes the camera's rotation into the
 * pixels: the server strips EXIF (and with it the orientation tag).
 */

/** Longest side stored: 800 CSS px on a 2× screen, and enough for the lightbox. */
export const SHOWCASE_MAX_EDGE_PX = 1600;
export const PHOTO_QUALITY = 0.82;

/** Scale (width, height) down to fit within maxEdge on the longest side. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** `photo.jpg` → `photo.webp`. */
export function renamed(name: string, ext: "webp" | "jpg"): string {
  return `${name.replace(/\.[^.]+$/, "") || "photo"}.${ext}`;
}

const encode = (canvas: HTMLCanvasElement, type: string) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, PHOTO_QUALITY));

/** The photo to upload: a resized WebP — or a JPEG where the browser cannot
 *  encode WebP — or the original whenever the browser can't decode or encode
 *  it at all (the server's own checks still apply). */
export async function shrinkPhoto(file: File): Promise<File> {
  if (typeof createImageBitmap !== "function") return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return file;
  }
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height, SHOWCASE_MAX_EDGE_PX);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    // A browser that cannot encode WebP hands back a PNG instead of failing.
    const webp = await encode(canvas, "image/webp");
    if (webp?.type === "image/webp") return new File([webp], renamed(file.name, "webp"), { type: "image/webp" });

    // JPEG has no alpha: a transparent PNG gets white, not black.
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    const jpeg = await encode(canvas, "image/jpeg");
    return jpeg ? new File([jpeg], renamed(file.name, "jpg"), { type: "image/jpeg" }) : file;
  } catch {
    return file;
  } finally {
    bitmap.close();
  }
}
