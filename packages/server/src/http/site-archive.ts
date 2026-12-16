/**
 * A site as one downloadable ZIP: `/f/<ref>/raw` of a site draft.
 *
 * Each file is stored, not deflated, so the length of the archive is known before the first byte
 * leaves and the reply can carry `Content-Length`. The bytes stream from the blob store one file at
 * a time, so the archive never sits in memory. Sizes are in the local headers' data descriptors:
 * the CRC-32 of a file is only known once its last byte has passed.
 */
import * as zlib from "node:zlib";
import { Effect } from "effect";
import { blobKey } from "../store/blob-store.ts";
import type { BlobStoreShape } from "../store/blob-store.ts";
import { StorageError } from "../store/errors.ts";

export interface ArchiveFile {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** A ZIP without ZIP64 holds at most 65 535 entries and 4 GiB. */
export const ARCHIVE_MAX_BYTES = 0xffff_ffff;
export const ARCHIVE_MAX_ENTRIES = 0xffff;

const LOCAL = 30;
const DESCRIPTOR = 16;
const CENTRAL = 46;
const END = 22;
/** Bit 3: sizes and CRC follow the data. Bit 11: names are UTF-8. */
const FLAGS = 0x0808;
/** 2020-01-01 00:00:00 in DOS time: the archive carries no clock. */
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

const encoder = new TextEncoder();

const TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** `zlib.crc32` is native from Node 22.2; older runtimes use the table below. */
const nativeCrc32: ((data: Uint8Array, value?: number) => number) | undefined = (
  zlib as { readonly crc32?: (data: Uint8Array, value?: number) => number }
).crc32;

/** Extend a finished CRC-32 (start at 0) with one chunk. */
const crcUpdate = (crc: number, chunk: Uint8Array): number => {
  if (typeof nativeCrc32 === "function") {
    return nativeCrc32(chunk, crc) >>> 0;
  }
  let value = (crc ^ 0xffff_ffff) >>> 0;
  for (const byte of chunk) {
    value = (TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  }
  return (value ^ 0xffff_ffff) >>> 0;
};

/** Total bytes of the archive, or `undefined` when it needs ZIP64. */
export const archiveLength = (files: ReadonlyArray<ArchiveFile>): number | undefined => {
  if (files.length > ARCHIVE_MAX_ENTRIES) {
    return undefined;
  }
  let total = END;
  for (const file of files) {
    const name = encoder.encode(file.path).length;
    total += LOCAL + name + file.sizeBytes + DESCRIPTOR + CENTRAL + name;
  }
  return total > ARCHIVE_MAX_BYTES ? undefined : total;
};

const localHeader = (name: Uint8Array): Uint8Array => {
  const out = new Uint8Array(LOCAL + name.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, FLAGS, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, DOS_TIME, true);
  view.setUint16(12, DOS_DATE, true);
  view.setUint16(26, name.length, true);
  out.set(name, LOCAL);
  return out;
};

const descriptor = (crc: number, size: number): Uint8Array => {
  const out = new Uint8Array(DESCRIPTOR);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x08074b50, true);
  view.setUint32(4, crc, true);
  view.setUint32(8, size, true);
  view.setUint32(12, size, true);
  return out;
};

interface Done {
  readonly name: Uint8Array;
  readonly crc: number;
  readonly size: number;
  readonly offset: number;
}

const directory = (done: ReadonlyArray<Done>, start: number): Uint8Array => {
  const names = done.reduce((sum, item) => sum + item.name.length, 0);
  const out = new Uint8Array(CENTRAL * done.length + names + END);
  const view = new DataView(out.buffer);
  let at = 0;
  for (const item of done) {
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
  view.setUint16(at + 8, done.length, true);
  view.setUint16(at + 10, done.length, true);
  view.setUint32(at + 12, at, true);
  view.setUint32(at + 16, start, true);
  return out;
};

/**
 * The archive of `files`, read lazily from `blobs`. A blob that is gone, or one whose length is not
 * the length the manifest promised, errors the stream: a short ZIP must never look whole.
 */
export const archiveStream = (
  blobs: BlobStoreShape,
  files: ReadonlyArray<ArchiveFile>,
): ReadableStream<Uint8Array> => {
  const done: Array<Done> = [];
  let next = 0;
  let written = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let current:
    | { readonly name: Uint8Array; readonly offset: number; readonly want: number }
    | undefined;
  let crc = 0;
  let size = 0;
  let closed = false;
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const emit = (bytes: Uint8Array): void => {
        written += bytes.length;
        controller.enqueue(bytes);
      };
      for (;;) {
        if (reader !== undefined && current !== undefined) {
          const chunk = await reader.read();
          if (!chunk.done) {
            crc = crcUpdate(crc, chunk.value);
            size += chunk.value.length;
            emit(chunk.value);
            return;
          }
          reader = undefined;
          if (size !== current.want) {
            controller.error(
              new StorageError({ message: "A site file does not have its recorded length." }),
            );
            return;
          }
          done.push({ name: current.name, crc, size, offset: current.offset });
          current = undefined;
          emit(descriptor(crc, size));
          return;
        }
        const file = files[next];
        if (file === undefined) {
          if (!closed) {
            closed = true;
            emit(directory(done, written));
          }
          controller.close();
          return;
        }
        next += 1;
        const body = await Effect.runPromise(
          blobs
            .getStream(blobKey(file.sha256), undefined)
            .pipe(Effect.orElseSucceed(() => undefined)),
        );
        if (body === undefined) {
          controller.error(new StorageError({ message: "A site file is unavailable." }));
          return;
        }
        const name = encoder.encode(file.path);
        current = { name, offset: written, want: file.sizeBytes };
        reader = body.getReader();
        crc = 0;
        size = 0;
        emit(localHeader(name));
        return;
      }
    },
    cancel: async () => {
      await reader?.cancel();
    },
  });
};
