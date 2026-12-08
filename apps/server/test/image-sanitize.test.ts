import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { ImageRejected, sanitizeImage } from "@/lib/image-sanitize";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name));

/** A real JPEG whose APP1 segment carries a GPS IFD (26deg 11' N) and whose COM
 *  segment names the camera — exactly what a phone photo of a print looks like. */
const jpeg = () => fixture("photo-with-exif.jpg");
/** A real PNG carrying tEXt chunks, including a written-out GPS position. */
const png = () => fixture("photo-with-text.png");
/** The JPEG above re-encoded by cwebp 1.5 with `-metadata all`: a VP8X header
 *  announcing an EXIF chunk that still carries the GPS IFD. */
const webp = () => fixture("photo-with-exif.webp");

/** A RIFF/WEBP file from raw chunks (fourcc + payload), padded as the spec says. */
function riff(chunks: [string, Buffer][]): Buffer {
  const body = Buffer.concat(
    chunks.map(([type, payload]) => {
      const head = Buffer.alloc(8);
      head.write(type, 0, "latin1");
      head.writeUInt32LE(payload.length, 4);
      return Buffer.concat([head, payload, Buffer.alloc(payload.length & 1)]);
    }),
  );
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}

describe("sanitizeImage", () => {
  it("strips the GPS block out of a JPEG", () => {
    const input = jpeg();
    // The fixture really does carry the location, or this test proves nothing.
    expect(input.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(true);

    const { kind, bytes } = sanitizeImage(input);

    expect(kind).toBe("jpg");
    expect(bytes.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
    expect(bytes.includes(Buffer.from("workshop camera"))).toBe(false);
    expect(bytes.length).toBeLessThan(input.length);
  });

  it("leaves the JPEG a structurally valid JPEG", () => {
    const { bytes } = sanitizeImage(jpeg());

    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(bytes.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    // The frame header, Huffman tables and scan must all survive; dropping any
    // of them would leave an undecodable file.
    for (const marker of [0xc0, 0xc4, 0xdb, 0xda]) {
      expect(bytes.includes(Buffer.from([0xff, marker]))).toBe(true);
    }
  });

  it("strips text chunks out of a PNG while keeping the image data", () => {
    const input = png();
    expect(input.includes(Buffer.from("tEXt"))).toBe(true);

    const { kind, bytes } = sanitizeImage(input);

    expect(kind).toBe("png");
    expect(bytes.includes(Buffer.from("tEXt"))).toBe(false);
    expect(bytes.includes(Buffer.from("GPS 26.1868"))).toBe(false);
    expect(bytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    for (const chunk of ["IHDR", "IDAT", "IEND"]) {
      expect(bytes.includes(Buffer.from(chunk))).toBe(true);
    }
  });

  it("strips the EXIF chunk out of a WebP and clears its VP8X flag", () => {
    const input = webp();
    expect(input.includes(Buffer.from("EXIF", "latin1"))).toBe(true);
    expect(input[20]! & 0x08).toBe(0x08);

    const { kind, bytes } = sanitizeImage(input);

    expect(kind).toBe("webp");
    expect(bytes.includes(Buffer.from("EXIF", "latin1"))).toBe(false);
    expect(bytes.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
    expect(bytes[20]! & 0x08).toBe(0);
    // Still a well-formed RIFF whose declared size matches, with its bitstream.
    expect(bytes.toString("latin1", 0, 4)).toBe("RIFF");
    expect(bytes.readUInt32LE(4) + 8).toBe(bytes.length);
    expect(bytes.includes(Buffer.from("VP8 ", "latin1"))).toBe(true);
  });

  it("keeps a simple WebP whole and drops unknown chunks", () => {
    const vp8l = Buffer.from([0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0]);
    const plain = riff([["VP8L", vp8l]]);
    expect(sanitizeImage(plain)).toEqual({ kind: "webp", bytes: plain });
    expect(sanitizeImage(riff([["VP8L", vp8l], ["XMP ", Buffer.from("<x:xmpmeta/>")], ["ZZZZ", Buffer.from("odd")]])).bytes).toEqual(plain);
  });

  it("refuses animated, bitstream-less and truncated WebP", () => {
    const frame = Buffer.alloc(10);
    const animatedFlag = Buffer.alloc(10);
    animatedFlag[0] = 0x02;
    expect(() => sanitizeImage(riff([["VP8X", animatedFlag], ["ANIM", Buffer.alloc(6)], ["ANMF", frame]]))).toThrow(ImageRejected);
    expect(() => sanitizeImage(riff([["VP8X", Buffer.alloc(10)]]))).toThrow(ImageRejected);
    const whole = webp();
    expect(() => sanitizeImage(whole.subarray(0, whole.length - 40))).toThrow(ImageRejected);
  });

  it("is idempotent — a sanitized image passes through unchanged", () => {
    const once = sanitizeImage(jpeg()).bytes;
    expect(sanitizeImage(once).bytes).toEqual(once);
    const pngOnce = sanitizeImage(png()).bytes;
    expect(sanitizeImage(pngOnce).bytes).toEqual(pngOnce);
    const webpOnce = sanitizeImage(webp()).bytes;
    expect(sanitizeImage(webpOnce).bytes).toEqual(webpOnce);
  });

  it("refuses anything that is not really a JPEG, PNG or WebP", () => {
    expect(() => sanitizeImage(Buffer.from("<svg onload=alert(1)>"))).toThrow(ImageRejected);
    expect(() => sanitizeImage(Buffer.from("GIF89a"))).toThrow(ImageRejected);
    expect(() => sanitizeImage(Buffer.alloc(0))).toThrow(ImageRejected);
  });

  it("rejects a truncated file rather than emitting half an image", () => {
    expect(() => sanitizeImage(jpeg().subarray(0, 40))).toThrow(ImageRejected);
    expect(() => sanitizeImage(png().subarray(0, 40))).toThrow(ImageRejected);
  });

  it("rejects a PNG whose chunk length runs past the end of the file", () => {
    const input = png();
    const forged = Buffer.from(input);
    // Overstate the IHDR length: a parser that trusted it would read out of
    // bounds or copy attacker-chosen bytes into the served file.
    forged.writeUInt32BE(0x7ffffff0, 8);
    expect(() => sanitizeImage(forged)).toThrow(ImageRejected);
  });
});
