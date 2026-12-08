/**
 * Minimal JPEG/PNG/WebP sanitiser for admin-uploaded showcase photos.
 *
 * There is no sharp/jimp in this project and a native image dependency is not
 * worth adding for a handful of gallery photos, so this does not re-encode or
 * resize. What it does do is refuse anything that is not really a JPEG, PNG or
 * still WebP, and strip the metadata containers — a phone photo carries EXIF with GPS
 * coordinates, and publishing that on the homepage would leak where the
 * workshop is.
 *
 * Structural parsing, not pattern matching: every segment/chunk is walked and
 * re-emitted, so a file that does not parse cleanly is rejected rather than
 * partially copied.
 */

export type ImageKind = "jpg" | "png" | "webp";

export interface SanitizedImage {
  kind: ImageKind;
  bytes: Buffer;
}

export class ImageRejected extends Error {}

const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
/** Standalone markers: no length field follows them. */
const JPEG_STANDALONE = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Chunks worth keeping: structure, palette, transparency, and the colour
 *  information a viewer needs to render the image as intended. Everything else
 *  — tEXt/iTXt/eXIf/tIME and any private chunk — is metadata we drop. */
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "sBIT"]);

/** Identify and strip metadata from an uploaded image, or throw ImageRejected. */
export function sanitizeImage(input: Buffer): SanitizedImage {
  if (input.length >= 2 && input[0] === 0xff && input[1] === JPEG_SOI) {
    return { kind: "jpg", bytes: stripJpeg(input) };
  }
  if (input.length >= 8 && input.subarray(0, 8).equals(PNG_MAGIC)) {
    return { kind: "png", bytes: stripPng(input) };
  }
  if (input.length >= 12 && input.toString("latin1", 0, 4) === "RIFF" && input.toString("latin1", 8, 12) === "WEBP") {
    return { kind: "webp", bytes: stripWebp(input) };
  }
  throw new ImageRejected("Only JPEG, PNG and WebP photos are accepted");
}

/** Copy a JPEG marker by marker, dropping every APPn and COM segment. */
function stripJpeg(input: Buffer): Buffer {
  const out: Buffer[] = [Buffer.from([0xff, 0xd8])];
  let i = 2;

  while (i + 1 < input.length) {
    if (input[i] !== 0xff) throw new ImageRejected("Malformed JPEG");
    // Fill bytes are legal padding before a marker.
    let marker = input[i + 1]!;
    let markerAt = i + 1;
    while (marker === 0xff && markerAt + 1 < input.length) {
      markerAt += 1;
      marker = input[markerAt]!;
    }
    if (marker === JPEG_EOI) {
      out.push(Buffer.from([0xff, 0xd9]));
      return Buffer.concat(out);
    }
    if (JPEG_STANDALONE.has(marker)) {
      out.push(Buffer.from([0xff, marker]));
      i = markerAt + 1;
      continue;
    }

    const lengthAt = markerAt + 1;
    if (lengthAt + 1 >= input.length) throw new ImageRejected("Truncated JPEG");
    const length = input.readUInt16BE(lengthAt);
    if (length < 2) throw new ImageRejected("Malformed JPEG segment");
    const segmentEnd = lengthAt + length;
    if (segmentEnd > input.length) throw new ImageRejected("Truncated JPEG segment");

    // APP0..APP15 (0xe0-0xef) and COM (0xfe) hold EXIF, XMP, ICC, thumbnails
    // and free text. None of it is needed to display the photo.
    const isMetadata = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    if (!isMetadata) {
      out.push(Buffer.from([0xff, marker]), input.subarray(lengthAt, segmentEnd));
    }

    if (marker === JPEG_SOS) {
      // Entropy-coded scan data runs to the end; it contains no metadata and
      // cannot be walked marker by marker, so copy the remainder verbatim.
      out.push(input.subarray(segmentEnd));
      return Buffer.concat(out);
    }
    i = segmentEnd;
  }
  throw new ImageRejected("Truncated JPEG");
}

/** Copy a PNG chunk by chunk, keeping only the rendering-critical ones. */
function stripPng(input: Buffer): Buffer {
  const out: Buffer[] = [PNG_MAGIC];
  let i = 8;
  let sawIhdr = false;
  let sawIdat = false;

  while (i + 8 <= input.length) {
    const length = input.readUInt32BE(i);
    // Chunk length is a 31-bit value by spec; the CRC adds four more bytes.
    if (length > 0x7fffffff) throw new ImageRejected("Malformed PNG chunk");
    const type = input.subarray(i + 4, i + 8).toString("latin1");
    const end = i + 12 + length;
    if (end > input.length) throw new ImageRejected("Truncated PNG chunk");

    if (type === "IHDR") sawIhdr = true;
    if (type === "IDAT") sawIdat = true;
    if (PNG_KEEP.has(type)) out.push(input.subarray(i, end));

    i = end;
    if (type === "IEND") {
      if (!sawIhdr || !sawIdat) throw new ImageRejected("Malformed PNG");
      return Buffer.concat(out);
    }
  }
  throw new ImageRejected("Truncated PNG");
}

/** WebP chunks kept: the bitstream (lossy VP8 or lossless VP8L), its alpha
 *  plane, the extended header, and the colour profile. EXIF, XMP and any
 *  unknown chunk are dropped; animation is refused (a showcase is stills). */
const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ICCP"]);
const VP8X_ANIMATION = 0x02;
const VP8X_XMP = 0x04;
const VP8X_EXIF = 0x08;

/** Copy a WebP chunk by chunk, keeping only what renders the still image. */
function stripWebp(input: Buffer): Buffer {
  const declared = input.readUInt32LE(4) + 8;
  if (declared > input.length) throw new ImageRejected("Truncated WebP");
  const chunks: Buffer[] = [];
  let i = 12;
  let sawBitstream = false;

  while (i < declared) {
    if (i + 8 > declared) throw new ImageRejected("Truncated WebP chunk");
    const type = input.toString("latin1", i, i + 4);
    const length = input.readUInt32LE(i + 4);
    const end = i + 8 + length + (length & 1); // chunks are padded to even size
    if (i + 8 + length > declared) throw new ImageRejected("Truncated WebP chunk");

    if (type === "ANIM" || type === "ANMF") throw new ImageRejected("Animated WebP is not accepted");
    if (type === "VP8 " || type === "VP8L") {
      if (sawBitstream) throw new ImageRejected("Malformed WebP");
      sawBitstream = true;
    }
    if (WEBP_KEEP.has(type)) {
      // Re-emit with its pad byte even if the source left the last one off.
      const chunk = Buffer.concat([input.subarray(i, i + 8 + length), Buffer.alloc(length & 1)]);
      if (type === "VP8X") {
        if (length < 10) throw new ImageRejected("Malformed WebP header");
        const flags = chunk[8]!;
        if (flags & VP8X_ANIMATION) throw new ImageRejected("Animated WebP is not accepted");
        // The metadata those flags announce is dropped, so drop the flags too.
        chunk[8] = flags & ~(VP8X_EXIF | VP8X_XMP);
      }
      chunks.push(chunk);
    }
    i = end;
  }
  if (!sawBitstream) throw new ImageRejected("Malformed WebP");

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}
