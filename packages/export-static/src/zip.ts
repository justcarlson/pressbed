/**
 * A pure ZIP writer for a static export.
 *
 * Every entry is stored, not deflated, and carries its CRC-32 and sizes in the local header. The
 * entry order is the order given, the DOS clock is fixed, and there are no extra fields: the same
 * files always make the same bytes. The layout reads like `site-archive.ts` in the server. It has
 * no ZIP64, so an export of more than 65 535 files or 4 GiB is refused.
 */
import * as zlib from "node:zlib";
import { Result } from "effect";
import { safePath } from "./paths.ts";

export interface ZipFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface ZipError {
  readonly _tag: "ZipError";
  readonly reason: string;
}

export const ZIP_MAX_ENTRIES = 0xffff;
export const ZIP_MAX_BYTES = 0xffff_ffff;

const LOCAL = 30;
const CENTRAL = 46;
const END = 22;
/** Bit 11: names are UTF-8. */
const FLAGS = 0x0800;
/** 2020-01-01 00:00:00 in DOS time: the archive carries no clock. */
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

const encoder = new TextEncoder();

const refuse = (reason: string): Result.Result<never, ZipError> =>
  Result.fail({ _tag: "ZipError", reason });

/** Bytes of the archive for these files, or `undefined` when it would need ZIP64. */
export const zipLength = (files: ReadonlyArray<ZipFile>): number | undefined => {
  if (files.length > ZIP_MAX_ENTRIES) return undefined;
  let total = END;
  for (const file of files) {
    const name = encoder.encode(file.path).length;
    total += LOCAL + name + file.bytes.length + CENTRAL + name;
  }
  return total > ZIP_MAX_BYTES ? undefined : total;
};

export const buildZip = (files: ReadonlyArray<ZipFile>): Result.Result<Uint8Array, ZipError> => {
  const seen = new Set<string>();
  for (const file of files) {
    if (safePath(file.path) !== file.path) return refuse(`unsafe path: ${file.path}`);
    if (seen.has(file.path)) return refuse(`duplicate path: ${file.path}`);
    seen.add(file.path);
  }
  const length = zipLength(files);
  if (length === undefined) return refuse("the export is too large for a ZIP without ZIP64");

  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  const central: Array<{
    readonly name: Uint8Array;
    readonly crc: number;
    readonly size: number;
    readonly offset: number;
  }> = [];
  let at = 0;
  for (const file of files) {
    const name = encoder.encode(file.path);
    const crc = zlib.crc32(file.bytes) >>> 0;
    central.push({ name, crc, size: file.bytes.length, offset: at });
    view.setUint32(at, 0x04034b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, FLAGS, true);
    view.setUint16(at + 8, 0, true);
    view.setUint16(at + 10, DOS_TIME, true);
    view.setUint16(at + 12, DOS_DATE, true);
    view.setUint32(at + 14, crc, true);
    view.setUint32(at + 18, file.bytes.length, true);
    view.setUint32(at + 22, file.bytes.length, true);
    view.setUint16(at + 26, name.length, true);
    out.set(name, at + LOCAL);
    out.set(file.bytes, at + LOCAL + name.length);
    at += LOCAL + name.length + file.bytes.length;
  }
  const start = at;
  for (const item of central) {
    view.setUint32(at, 0x02014b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 20, true);
    view.setUint16(at + 8, FLAGS, true);
    view.setUint16(at + 10, 0, true);
    view.setUint16(at + 12, DOS_TIME, true);
    view.setUint16(at + 14, DOS_DATE, true);
    view.setUint32(at + 16, item.crc, true);
    view.setUint32(at + 20, item.size, true);
    view.setUint32(at + 24, item.size, true);
    view.setUint16(at + 28, item.name.length, true);
    view.setUint32(at + 42, item.offset, true);
    out.set(item.name, at + CENTRAL);
    at += CENTRAL + item.name.length;
  }
  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 8, central.length, true);
  view.setUint16(at + 10, central.length, true);
  view.setUint32(at + 12, at - start, true);
  view.setUint32(at + 16, start, true);
  return Result.succeed(out);
};

const decoder = new TextDecoder("utf-8");

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/**
 * Read a stored ZIP through its central directory. It takes only what `buildZip` and the server
 * write: no compression, no ZIP64, no comment. Every path is checked with `safePath`, every CRC
 * and every offset is checked, and any doubt is a refusal.
 */
export const readZip = (zip: Uint8Array): Result.Result<ReadonlyArray<ZipFile>, ZipError> => {
  if (zip.length < END) return refuse("the archive is too short to be a ZIP");
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - END;
  if (view.getUint32(end, true) !== 0x06054b50 || view.getUint16(end + 20, true) !== 0) {
    return refuse("the archive has no end record, or it has a comment");
  }
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  let at = view.getUint32(end + 16, true);
  if (at + size !== end) return refuse("the central directory does not end at the end record");
  const seen = new Set<string>();
  const files: Array<ZipFile> = [];
  for (let index = 0; index < count; index += 1) {
    if (at + CENTRAL > end || view.getUint32(at, true) !== 0x02014b50) {
      return refuse("the central directory is damaged");
    }
    const crc = view.getUint32(at + 16, true);
    const stored = view.getUint32(at + 20, true);
    const length = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const skip = view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    const offset = view.getUint32(at + 42, true);
    if (view.getUint16(at + 10, true) !== 0 || stored !== length) {
      return refuse("the archive holds a compressed entry");
    }
    if (at + CENTRAL + nameLength > end) return refuse("the central directory is damaged");
    const raw = zip.subarray(at + CENTRAL, at + CENTRAL + nameLength);
    const name = decoder.decode(raw);
    if (!sameBytes(encoder.encode(name), raw)) return refuse("an entry name is not UTF-8");
    const path = safePath(name);
    if (path === undefined || path !== name) return refuse(`unsafe path: ${name}`);
    if (seen.has(path)) return refuse(`duplicate path: ${path}`);
    seen.add(path);
    if (offset + LOCAL > end || view.getUint32(offset, true) !== 0x04034b50) {
      return refuse(`the local header of ${path} is damaged`);
    }
    const start =
      offset + LOCAL + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    if (start + length > at) return refuse(`${path} runs past its place in the archive`);
    const bytes = zip.slice(start, start + length);
    if (zlib.crc32(bytes) >>> 0 !== crc) return refuse(`bad CRC for ${path}`);
    files.push({ path, bytes });
    at += CENTRAL + nameLength + skip;
  }
  return at === end ? Result.succeed(files) : refuse("the central directory has extra bytes");
};
