import { Readable } from "node:stream";
import { findModel } from "@print/db";
import { UUID_RE } from "@print/shared";
import { jsonError } from "@/lib/api-util";
import { getQuoteSessionId, isAdmin } from "@/lib/session";
import { openPrivateFile } from "@/lib/storage";
import { MAX_THUMB_BYTES, resolveThumb } from "@/lib/thumbs";

/** Serve the worker-rendered thumbnail PNG. */
export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!UUID_RE.test(id)) return jsonError(404, "NOT_FOUND", "No thumbnail");

  const model = await findModel(id);
  if (!model) return jsonError(404, "NOT_FOUND", "No thumbnail");

  const sessionId = await getQuoteSessionId();
  const authorised = model.sessionId === sessionId || (await isAdmin());
  if (!authorised) return jsonError(404, "NOT_FOUND", "No thumbnail");

  const path = await resolveThumb(model.id, model.fileHash, model.thumbPath);
  if (!path) return jsonError(404, "NOT_FOUND", "No thumbnail");

  let opened: Awaited<ReturnType<typeof openPrivateFile>>;
  try {
    opened = await openPrivateFile(path, MAX_THUMB_BYTES);
  } catch {
    return jsonError(404, "NOT_FOUND", "No thumbnail");
  }

  const stream = Readable.toWeb(opened.handle.createReadStream()) as unknown as ReadableStream;
  return new Response(stream, {
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(opened.size),
      "Cache-Control": "private, no-store",
    },
  });
}
