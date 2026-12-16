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
  /**
   * The offset one past the first real end-of-image marker (found by walking the segments and the
   * entropy-coded data, not by looking at the last two bytes), or -1 when the file lacks one.
   * A file is a clean JPEG only when this equals its length.
   */
  readonly endsAt: number;
}

/** The frame types a PDF viewer decodes: baseline, extended sequential and progressive Huffman. */
const isSupportedFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xc2;

/** Any other start-of-frame marker: lossless, differential or arithmetic. They are refused. */
const isOtherFrame = (marker: number): boolean =>
  marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/**
 * Walk the JPEG segments: the frame header (with its bounds checked), then each scan and its
 * entropy-coded data up to the end-of-image marker. Returns `undefined` when the structure is
 * broken or the frame type is not one a viewer may decode.
 */
export const jpegFrame = (bytes: Uint8Array): JpegFrame | undefined => {
  if (!hasMagic(bytes, JPEG_MAGIC)) return undefined;
  let frame: Omit<JpegFrame, "endsAt"> | undefined;
  let at = 2;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd9) {
      return frame === undefined ? undefined : { ...frame, endsAt: at + 2 };
    }
    if (marker === 0x01) {
      at += 2;
      continue;
    }
    // A second start of image, a stray restart marker or a stuffed zero outside a scan is broken.
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) return undefined;
    if (at + 4 > bytes.length) return undefined;
    const length = be16(bytes, at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return undefined;
    if (isOtherFrame(marker)) return undefined;
    if (isSupportedFrame(marker)) {
      const components = bytes[at + 9] ?? 0;
      if (frame !== undefined || components < 1 || length < 8 + components * 3) return undefined;
      frame = {
        precision: bytes[at + 4] ?? 0,
        height: be16(bytes, at + 5),
        width: be16(bytes, at + 7),
        components,
      };
    }
    at += 2 + length;
    if (marker === 0xda) {
      if (frame === undefined) return undefined;
      // Entropy-coded data: skip stuffed zeros, restart markers and fill bytes up to the next marker.
      while (at + 1 < bytes.length) {
        if (bytes[at] !== 0xff) {
          at += 1;
          continue;
        }
        const next = bytes[at + 1] ?? 0;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          at += 2;
        } else if (next === 0xff) {
          at += 1;
        } else {
          break;
        }
      }
    }
  }
  return frame === undefined ? undefined : { ...frame, endsAt: -1 };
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
