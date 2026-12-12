/**
 * The ZIP side of the worker: a central-directory reader and the SVG file-tree card.
 *
 * The reader never inflates a byte. It reads the end record and the central directory, which hold
 * every name and size, so a zip bomb costs no more than a small zip. The entry count and the
 * directory size are bounded.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { Option } from "effect";
import { tryOption } from "./base.ts";

/** Entries that one listing keeps. A bigger archive reports its true total and `truncated`. */
export const MAX_ZIP_ENTRIES = 5000;
/** The most bytes of central directory that the reader loads. */
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN = 22;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ENTRY_SIGNATURE = 0x02014b50;
const ENTRY_FIXED = 46;
/** The end record sits in the last 64 KiB plus its own size, because a comment may follow it. */
const TAIL_BYTES = 0xffff + EOCD_MIN;
const MAX_NAME_CHARS = 300;

export interface ZipEntry {
  readonly name: string;
  readonly size: number;
  readonly compressed: number;
  readonly dir: boolean;
}

export interface ZipListing {
  /** At most `MAX_ZIP_ENTRIES` entries, in archive order. */
  readonly entries: ReadonlyArray<ZipEntry>;
  /** The entry count that the archive claims. */
  readonly total: number;
  readonly truncated: boolean;
  /** The sum of the sizes of the entries that are kept. */
  readonly totalBytes: number;
}

const u16 = (buffer: Buffer, at: number): number => buffer.readUInt16LE(at);
const u32 = (buffer: Buffer, at: number): number => buffer.readUInt32LE(at);
const u64 = (buffer: Buffer, at: number): number => Number(buffer.readBigUInt64LE(at));

/** The name without control characters, cut to a sane length. */
const cleanName = (raw: string): string =>
  [...raw]
    .map((char) => ((char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f" ? " " : char))
    .join("")
    .slice(0, MAX_NAME_CHARS);

const utf8 = new TextDecoder("utf-8", { fatal: false });
const latin1 = new TextDecoder("latin1");

interface Directory {
  readonly offset: number;
  readonly size: number;
  readonly count: number;
}

const findEocd = (tail: Buffer): number => {
  for (let at = tail.length - EOCD_MIN; at >= 0; at -= 1) {
    if (u32(tail, at) === EOCD_SIGNATURE) return at;
  }
  return -1;
};

/** Parse the end record and, for a zip64 archive, its wider twin. */
const locateDirectory = (
  tail: Buffer,
  read: (position: number, length: number) => Buffer,
): Directory | undefined => {
  const at = findEocd(tail);
  if (at < 0) return undefined;
  let count = u16(tail, at + 10);
  let size = u32(tail, at + 12);
  let offset = u32(tail, at + 16);
  const wide = count === 0xffff || size === 0xffffffff || offset === 0xffffffff;
  if (wide) {
    const locatorAt = at - 20;
    if (locatorAt < 0 || u32(tail, locatorAt) !== ZIP64_LOCATOR_SIGNATURE) return undefined;
    const recordAt = u64(tail, locatorAt + 8);
    const record = read(recordAt, 56);
    if (record.length < 56 || u32(record, 0) !== ZIP64_EOCD_SIGNATURE) return undefined;
    count = u64(record, 32);
    size = u64(record, 40);
    offset = u64(record, 48);
  }
  return { offset, size, count };
};

/** Parse the central directory in `directory`. A bad signature or a cut record ends the walk. */
const walkDirectory = (buffer: Buffer, count: number): ZipListing => {
  const entries: Array<ZipEntry> = [];
  let totalBytes = 0;
  let position = 0;
  while (entries.length < Math.min(count, MAX_ZIP_ENTRIES)) {
    if (position + ENTRY_FIXED > buffer.length || u32(buffer, position) !== ENTRY_SIGNATURE) break;
    const flags = u16(buffer, position + 8);
    let compressed = u32(buffer, position + 20);
    let size = u32(buffer, position + 24);
    const nameLength = u16(buffer, position + 28);
    const extraLength = u16(buffer, position + 30);
    const commentLength = u16(buffer, position + 32);
    const nameStart = position + ENTRY_FIXED;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > buffer.length) break;
    const rawName = buffer.subarray(nameStart, nameStart + nameLength);
    if (size === 0xffffffff || compressed === 0xffffffff) {
      // The zip64 extra field (id 1) holds the true sizes, in a fixed order.
      let extraAt = nameStart + nameLength;
      const extraEnd = extraAt + extraLength;
      while (extraAt + 4 <= extraEnd) {
        const id = u16(buffer, extraAt);
        const length = u16(buffer, extraAt + 2);
        if (id === 1) {
          let field = extraAt + 4;
          if (size === 0xffffffff && field + 8 <= extraEnd) {
            size = u64(buffer, field);
            field += 8;
          }
          if (compressed === 0xffffffff && field + 8 <= extraEnd) {
            compressed = u64(buffer, field);
          }
          break;
        }
        extraAt += 4 + length;
      }
    }
    const name = cleanName((flags & 0x800) === 0 ? latin1.decode(rawName) : utf8.decode(rawName));
    if (name !== "") {
      entries.push({ name, size, compressed, dir: name.endsWith("/") });
      totalBytes += size;
    }
    position = next;
  }
  return { entries, total: count, truncated: count > entries.length, totalBytes };
};

/** Read the listing of the ZIP file at `file`. Anything that is not a ZIP gives none. */
export const readZipListing = (file: string): Option.Option<ZipListing> => {
  const opened = tryOption(() => openSync(file, "r"));
  if (Option.isNone(opened)) return Option.none();
  const fd = opened.value;
  const listing = tryOption((): ZipListing | undefined => {
    const read = (position: number, length: number): Buffer => {
      const buffer = Buffer.alloc(length);
      const got = readSync(fd, buffer, 0, length, position);
      return buffer.subarray(0, got);
    };
    const size = fstatSync(fd).size;
    const tail = read(Math.max(0, size - TAIL_BYTES), Math.min(size, TAIL_BYTES));
    const directory = tail.length < EOCD_MIN ? undefined : locateDirectory(tail, read);
    return directory === undefined ||
      directory.size > MAX_DIRECTORY_BYTES ||
      directory.offset + directory.size > size
      ? undefined
      : walkDirectory(read(directory.offset, directory.size), directory.count);
  });
  tryOption(() => closeSync(fd));
  return Option.flatMap(listing, (value) => Option.fromNullishOr(value));
};

// --- SVG card ------------------------------------------------------------------------------------

export const CARD_WIDTH = 960;
export const CARD_HEIGHT = 540;
const CARD_ROWS = 12;
const ROW_HEIGHT = 30;
const NAME_CHARS = 64;

const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

/** XML-escape text. Characters that XML 1.0 forbids become a space. */
export const xmlEscape = (text: string): string =>
  [...text]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return " ";
      if (code === 0xfffe || code === 0xffff || (code >= 0xd800 && code <= 0xdfff)) return " ";
      return XML_ENTITIES[char] ?? char;
    })
    .join("");

const fit = (text: string, limit: number): string => {
  const chars = [...text];
  return chars.length <= limit ? text : `…${chars.slice(chars.length - limit + 1).join("")}`;
};

const sizeText = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
};

/** A 960x540 SVG file-tree card of an archive: its name, a summary line and the first names. */
export const zipCardSvg = (title: string, listing: ZipListing): string => {
  const files = listing.entries.filter((entry) => !entry.dir);
  const shown = listing.entries.slice(0, CARD_ROWS);
  const more = listing.total - shown.length;
  const summary = `${listing.total} ${listing.total === 1 ? "entry" : "entries"}, ${files.length} ${
    files.length === 1 ? "file" : "files"
  }, ${sizeText(listing.totalBytes)} unpacked`;
  const rows = shown
    .map((entry, index) => {
      const y = 150 + index * ROW_HEIGHT;
      const depth = Math.min(entry.name.replace(/\/$/u, "").split("/").length - 1, 6);
      const leaf = entry.name.replace(/\/$/u, "").split("/").at(-1) ?? entry.name;
      const label = `${entry.dir ? "▸ " : ""}${fit(leaf, NAME_CHARS - depth * 2)}${entry.dir ? "/" : ""}`;
      return (
        `<text x="${64 + depth * 20}" y="${y}" class="n">${xmlEscape(label)}</text>` +
        (entry.dir
          ? ""
          : `<text x="896" y="${y}" class="s" text-anchor="end">${sizeText(entry.size)}</text>`)
      );
    })
    .join("");
  const tail =
    more > 0
      ? `<text x="64" y="${150 + shown.length * ROW_HEIGHT}" class="s">+ ${more} more</text>`
      : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" role="img">` +
    `<title>${xmlEscape(title)}</title>` +
    `<style>.n{font:20px monospace;fill:#e8ecf1}.s{font:18px monospace;fill:#8b96a5}.t{font:bold 28px sans-serif;fill:#ffffff}</style>` +
    `<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="#161b22"/>` +
    `<rect x="24" y="24" width="${CARD_WIDTH - 48}" height="${CARD_HEIGHT - 48}" rx="16" fill="#0d1117" stroke="#30363d"/>` +
    `<text x="64" y="78" class="t">${xmlEscape(fit(title, 48))}</text>` +
    `<text x="64" y="112" class="s">${xmlEscape(summary)}</text>` +
    rows +
    tail +
    `</svg>\n`
  );
};
