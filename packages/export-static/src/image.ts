/** Byte-level readers for the two image formats a saved visual may use. No decoding happens here. */

export type ImageMime = "image/png" | "image/jpeg";

export const PNG_MAGIC: ReadonlyArray<number> = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const JPEG_MAGIC: ReadonlyArray<number> = [0xff, 0xd8, 0xff];

export const hasMagic = (bytes: Uint8Array, magic: ReadonlyArray<number>): boolean =>
  bytes.length >= magic.length && magic.every((byte, at) => bytes[at] === byte);

/** The mime type that the first bytes of a file claim, or `undefined` when neither magic matches. */
export const sniffImage = (bytes: Uint8Array): ImageMime | undefined => {
  if (hasMagic(bytes, PNG_MAGIC)) return "image/png";
  if (hasMagic(bytes, JPEG_MAGIC)) return "image/jpeg";
  return undefined;
};

export const be16 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

export const be32 = (bytes: Uint8Array, at: number): number =>
  (bytes[at] ?? 0) * 0x1000000 +
  (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));

export const chunkType = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);

export interface JpegFrame {
  readonly precision: number;
  readonly width: number;
  readonly height: number;
  readonly components: number;
  /** The offset one past the final end-of-image marker, or -1 when the file lacks one. */
  readonly endsAt: number;
}

/** A start-of-frame marker carries the size: baseline, extended, progressive and lossless. */
const isFrameMarker = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** Walk the JPEG segments up to the frame header. Returns `undefined` when the structure is broken. */
export const jpegFrame = (bytes: Uint8Array): JpegFrame | undefined => {
  if (!hasMagic(bytes, JPEG_MAGIC)) return undefined;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
    } else if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2;
    } else {
      const length = be16(bytes, at + 2);
      if (length < 2) return undefined;
      if (isFrameMarker(marker)) {
        const last = bytes.length - 2;
        return {
          precision: bytes[at + 4] ?? 0,
          height: be16(bytes, at + 5),
          width: be16(bytes, at + 7),
          components: bytes[at + 9] ?? 0,
          endsAt: bytes[last] === 0xff && bytes[last + 1] === 0xd9 ? bytes.length : -1,
        };
      }
      at += 2 + length;
    }
  }
  return undefined;
};

export interface PngInfo {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace: number;
  readonly palette: Uint8Array | undefined;
  readonly data: ReadonlyArray<Uint8Array>;
  /** True when a well-formed IEND chunk is the last thing in the file. */
  readonly closed: boolean;
}

/** Walk the PNG chunks. Returns `undefined` when a chunk runs past the end of the file. */
export const pngInfo = (bytes: Uint8Array): PngInfo | undefined => {
  if (!hasMagic(bytes, PNG_MAGIC)) return undefined;
  let at = PNG_MAGIC.length;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = 0;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  let closed = false;
  const data: Array<Uint8Array> = [];
  while (at + 12 <= bytes.length) {
    const length = be32(bytes, at);
    const type = chunkType(bytes, at + 4);
    if (at + 12 + length > bytes.length) return undefined;
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR" && length === 13) {
      width = be32(body, 0);
      height = be32(body, 4);
      bitDepth = body[8] ?? 0;
      colorType = body[9] ?? -1;
      interlace = body[12] ?? 0;
    } else if (type === "PLTE") {
      palette = body;
    } else if (type === "IDAT") {
      data.push(body);
    }
    at += 12 + length;
    if (type === "IEND") {
      closed = at === bytes.length && length === 0;
      break;
    }
  }
  return { width, height, bitDepth, colorType, interlace, palette, data, closed };
};
