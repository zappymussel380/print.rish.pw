/**
 * A small streaming tar (POSIX ustar) writer and reader for backups: entries
 * stream from and to disk, so a backup of many gigabytes never sits in
 * memory. Regular files only — directories, links and extended headers from
 * other tools are skipped on reading, never followed.
 */

const BLOCK = 512;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface TarEntrySource {
  name: string;
  size: number;
  mtime?: Date;
  /** The entry's bytes; must yield exactly `size` of them. */
  body: () => AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;
}

function writeString(block: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encoder.encode(value);
  if (bytes.length > length) throw new Error(`tar field too long: ${value}`);
  block.set(bytes, offset);
}

function writeOctal(block: Uint8Array, offset: number, length: number, value: number): void {
  // length - 1 digits and a NUL terminator. 11 digits cover sizes to 8 GiB;
  // larger sizes use the base-256 form GNU tar and libarchive read.
  const digits = value.toString(8);
  if (digits.length <= length - 1) {
    writeString(block, offset, length, digits.padStart(length - 1, "0"));
    return;
  }
  block[offset] = 0x80;
  let rest = BigInt(value);
  for (let i = offset + length - 1; i > offset; i--) {
    block[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
}

/** Split a path into ustar's name (100) and prefix (155) fields. */
function splitName(path: string): { name: string; prefix: string } {
  if (encoder.encode(path).length <= 100) return { name: path, prefix: "" };
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100) return { name, prefix };
  }
  throw new Error(`tar path too long: ${path}`);
}

export function tarHeader(path: string, size: number, mtime = new Date()): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const { name, prefix } = splitName(path);
  writeString(block, 0, 100, name);
  writeOctal(block, 100, 8, 0o600);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  writeOctal(block, 124, 12, size);
  writeOctal(block, 136, 12, Math.floor(mtime.getTime() / 1000));
  block.fill(0x20, 148, 156); // checksum counts as spaces while summing
  block[156] = 0x30; // '0': regular file
  writeString(block, 257, 6, "ustar");
  writeString(block, 263, 2, "00");
  writeString(block, 345, 155, prefix);
  let sum = 0;
  for (const byte of block) sum += byte;
  writeString(block, 148, 7, sum.toString(8).padStart(6, "0"));
  block[155] = 0x20;
  return block;
}

const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/** A tar archive of the given entries, produced lazily as a stream. */
export function tarStream(entries: AsyncIterable<TarEntrySource> | Iterable<TarEntrySource>): ReadableStream<Uint8Array> {
  async function* generate(): AsyncGenerator<Uint8Array> {
    for await (const entry of entries) {
      yield tarHeader(entry.name, entry.size, entry.mtime);
      let written = 0;
      const body = entry.body();
      const iterable = body instanceof ReadableStream ? (body as unknown as AsyncIterable<Uint8Array>) : body;
      for await (const chunk of iterable) {
        written += chunk.length;
        if (written > entry.size) throw new Error(`${entry.name} grew while it was being backed up`);
        yield chunk;
      }
      if (written !== entry.size) throw new Error(`${entry.name} changed size while it was being backed up`);
      const pad = padding(entry.size);
      if (pad) yield new Uint8Array(pad);
    }
    yield new Uint8Array(BLOCK * 2);
  }
  const iterator = generate();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });
}

// ------------------------------------------------------------------ reading

export class TarFormatError extends Error {}

export interface TarEntry {
  name: string;
  size: number;
  /** "file" for regular files; everything else is skipped by readTar. */
  type: "file";
}

function readString(block: Uint8Array, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return decoder.decode(end === -1 ? field : field.subarray(0, end));
}

function readNumber(block: Uint8Array, offset: number, length: number): number {
  if (block[offset]! & 0x80) {
    let value = 0n;
    for (let i = offset + 1; i < offset + length; i++) value = (value << 8n) | BigInt(block[i]!);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new TarFormatError("tar entry too large");
    return Number(value);
  }
  const text = readString(block, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new TarFormatError("not a tar archive");
  return text ? parseInt(text, 8) : 0;
}

function checksumOk(block: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return readNumber(block, 148, 8) === sum;
}

/** Pulls exactly the bytes asked for out of a byte stream. */
class ByteReader {
  private buffer = new Uint8Array(0);
  private offset = 0;
  private done = false;
  /** Bytes consumed so far. */
  position = 0;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const { value, done } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    const rest = this.buffer.subarray(this.offset);
    const merged = new Uint8Array(rest.length + value.length);
    merged.set(rest);
    merged.set(value, rest.length);
    this.buffer = merged;
    this.offset = 0;
    return true;
  }

  /** Exactly n bytes, or null at a clean end of stream. */
  async exact(n: number): Promise<Uint8Array | null> {
    while (this.buffer.length - this.offset < n) {
      if (!(await this.fill())) {
        if (this.buffer.length - this.offset === 0) return null;
        throw new TarFormatError("the archive ends in the middle of an entry (an incomplete download?)");
      }
    }
    const out = this.buffer.slice(this.offset, this.offset + n);
    this.offset += n;
    this.position += n;
    return out;
  }

  /** Up to n bytes (at least one), as they arrive. */
  async some(n: number): Promise<Uint8Array> {
    if (this.buffer.length - this.offset === 0 && !(await this.fill())) {
      throw new TarFormatError("the archive ends in the middle of an entry (an incomplete download?)");
    }
    const take = Math.min(n, this.buffer.length - this.offset);
    const out = this.buffer.subarray(this.offset, this.offset + take);
    this.offset += take;
    this.position += take;
    return out;
  }

  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) left -= (await this.some(left)).length;
  }
}

/**
 * Read a tar stream entry by entry. `onEntry` gets each regular file and an
 * iterable of its bytes; whatever it doesn't read is skipped. Throws
 * TarFormatError on anything that isn't a well-formed archive.
 */
export async function readTar(
  stream: ReadableStream<Uint8Array>,
  onEntry: (entry: TarEntry, body: AsyncIterable<Uint8Array>) => Promise<void>,
): Promise<void> {
  const bytes = new ByteReader(stream.getReader());
  let longName: string | null = null;
  let sawAny = false;
  for (;;) {
    const header = await bytes.exact(BLOCK);
    if (!header) {
      if (!sawAny) throw new TarFormatError("that file is empty");
      return; // tolerate a missing end-of-archive marker
    }
    if (header.every((b) => b === 0)) return;
    if (!checksumOk(header)) throw new TarFormatError(sawAny ? "the archive is damaged" : "that file isn't a backup archive");
    sawAny = true;
    const size = readNumber(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const magic = readString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? readString(header, 345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${readString(header, 0, 100)}` : readString(header, 0, 100));
    longName = null;

    if (type === "L") {
      // GNU long name: the next header's name. Bounded: it's held in memory.
      if (size > 4096) throw new TarFormatError("the archive is damaged (an entry name is too long)");
      const data = await bytes.exact(size + padding(size));
      longName = decoder.decode(data!.subarray(0, size)).replace(/\0+$/, "");
      continue;
    }
    if (type !== "0" && type !== "\0") {
      await bytes.skip(size + padding(size));
      continue;
    }
    let left = size;
    const body: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        while (left > 0) {
          const chunk = await bytes.some(Math.min(left, 1 << 20));
          left -= chunk.length;
          yield chunk;
        }
      },
    };
    await onEntry({ name, size, type: "file" }, body);
    if (left > 0) await bytes.skip(left);
    await bytes.skip(padding(size));
  }
}

/** Collect a small entry's bytes, refusing more than `max`. */
export async function collect(body: AsyncIterable<Uint8Array>, size: number, max: number): Promise<Uint8Array> {
  if (size > max) throw new TarFormatError("an entry in the archive is larger than it should be");
  const out = new Uint8Array(size);
  let at = 0;
  for await (const chunk of body) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
