/**
 * The entry names of a stored ZIP, read from its central directory with ranged reads.
 *
 * The probe keeps a capped list of names in the draft's media facts. A bigger archive, or one that
 * was probed before the cap rose, needs the rest: this reads the central directory again. It never
 * inflates a byte, and it loads at most `MAX_DIRECTORY_BYTES` of directory.
 */
import { Effect } from "effect";
import { blobKey } from "./blob-store.ts";
import type { BlobStoreShape } from "./blob-store.ts";
import type { StorageError } from "./errors.ts";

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

const utf8 = new TextDecoder("utf-8", { fatal: false });
const latin1 = new TextDecoder("latin1");

/** The name without control characters, cut to a sane length: as the worker's probe writes it. */
const cleanName = (raw: string): string =>
  [...raw]
    .map((char) => ((char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f" ? " " : char))
    .join("")
    .slice(0, MAX_NAME_CHARS);

const viewOf = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

interface Directory {
  readonly offset: number;
  readonly size: number;
  readonly count: number;
}

const findEocd = (tail: DataView): number => {
  for (let at = tail.byteLength - EOCD_MIN; at >= 0; at -= 1) {
    if (tail.getUint32(at, true) === EOCD_SIGNATURE) return at;
  }
  return -1;
};

const names = (bytes: Uint8Array, count: number): ReadonlyArray<string> => {
  const view = viewOf(bytes);
  const out: Array<string> = [];
  let position = 0;
  let seen = 0;
  while (seen < count) {
    if (
      position + ENTRY_FIXED > bytes.length ||
      view.getUint32(position, true) !== ENTRY_SIGNATURE
    ) {
      break;
    }
    const flags = view.getUint16(position + 8, true);
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const nameStart = position + ENTRY_FIXED;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > bytes.length) break;
    const raw = bytes.subarray(nameStart, nameStart + nameLength);
    const name = cleanName((flags & 0x800) === 0 ? latin1.decode(raw) : utf8.decode(raw));
    if (name !== "") out.push(name);
    position = next;
    seen += 1;
  }
  return out;
};

/**
 * Every entry name of the ZIP stored under `sha256`, in archive order. `undefined` when the blob
 * is gone, is not a ZIP the reader understands, or has a directory that is too big.
 */
export const readZipNames = (
  blobs: BlobStoreShape,
  sha256: string,
): Effect.Effect<ReadonlyArray<string> | undefined, StorageError> =>
  Effect.gen(function* () {
    const key = blobKey(sha256);
    const head = yield* blobs.head(key);
    if (head === undefined || head.size < EOCD_MIN) return undefined;
    const read = (start: number, length: number) =>
      length <= 0
        ? Effect.succeed(new Uint8Array(0))
        : blobs.getRange(key, start, start + length - 1);
    const tailStart = Math.max(0, head.size - TAIL_BYTES);
    const tailBytes = yield* read(tailStart, head.size - tailStart);
    if (tailBytes === undefined) return undefined;
    const tail = viewOf(tailBytes);
    const at = findEocd(tail);
    if (at < 0) return undefined;
    let directory: Directory = {
      count: tail.getUint16(at + 10, true),
      size: tail.getUint32(at + 12, true),
      offset: tail.getUint32(at + 16, true),
    };
    if (
      directory.count === 0xffff ||
      directory.size === 0xffffffff ||
      directory.offset === 0xffffffff
    ) {
      const locatorAt = at - 20;
      if (locatorAt < 0 || tail.getUint32(locatorAt, true) !== ZIP64_LOCATOR_SIGNATURE) {
        return undefined;
      }
      const recordAt = Number(tail.getBigUint64(locatorAt + 8, true));
      const recordBytes = yield* read(recordAt, 56);
      if (recordBytes === undefined || recordBytes.length < 56) return undefined;
      const record = viewOf(recordBytes);
      if (record.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) return undefined;
      directory = {
        count: Number(record.getBigUint64(32, true)),
        size: Number(record.getBigUint64(40, true)),
        offset: Number(record.getBigUint64(48, true)),
      };
    }
    if (directory.size > MAX_DIRECTORY_BYTES || directory.offset + directory.size > head.size) {
      return undefined;
    }
    const bytes = yield* read(directory.offset, directory.size);
    return bytes === undefined ? undefined : names(bytes, directory.count);
  });
