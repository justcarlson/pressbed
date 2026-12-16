import { crc32, deflateSync } from "node:zlib";

const be32 = (value: number): Uint8Array =>
  Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);

const join = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

const chunk = (type: string, body: Uint8Array): Uint8Array => {
  const typed = join(ascii(type), body);
  return join(be32(body.length), typed, be32(crc32(typed)));
};

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

export interface PngOptions {
  /** PNG colour type: 0 gray, 2 RGB, 3 palette, 6 RGBA. */
  readonly colorType?: number;
  readonly extraChunks?: ReadonlyArray<Uint8Array>;
  readonly trailing?: Uint8Array;
}

const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 6: 4 };

/** A real PNG: the header is honest and the pixel data is a zlib stream of filtered rows. */
export const png = (width: number, height: number, options: PngOptions = {}): Uint8Array => {
  const colorType = options.colorType ?? 2;
  const channels = CHANNELS[colorType] ?? 3;
  const header = join(be32(width), be32(height), Uint8Array.of(8, colorType, 0, 0, 0));
  // A header that claims a huge canvas still carries a tiny body: the validator reads headers only.
  const rows = Math.min(height, 4);
  const raw = new Uint8Array(rows * (1 + Math.min(width, 4) * channels));
  const palette = colorType === 3 ? [chunk("PLTE", Uint8Array.of(255, 0, 0, 0, 0, 255))] : [];
  return join(
    PNG_SIGNATURE,
    chunk("IHDR", header),
    ...palette,
    ...(options.extraChunks ?? []),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
    options.trailing ?? new Uint8Array(0),
  );
};

/** A structurally valid JPEG shell: start of image, one frame header and the end marker. */
export const jpeg = (
  width: number,
  height: number,
  options: {
    readonly components?: number;
    readonly trailing?: Uint8Array;
    /** The start-of-frame marker byte: `0xc0` baseline by default, `0xc3` lossless. */
    readonly sof?: number;
    /** Entropy-coded bytes: a start-of-scan header and this data go before the end marker. */
    readonly scan?: Uint8Array;
  } = {},
): Uint8Array => {
  const components = options.components ?? 3;
  const frame = [
    0xff,
    options.sof ?? 0xc0,
    0x00,
    8 + components * 3,
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    components,
    ...Array.from({ length: components }, (_, index) => [index + 1, 0x11, 0]).flat(),
  ];
  return join(
    Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00),
    Uint8Array.from(frame),
    options.scan === undefined
      ? new Uint8Array(0)
      : join(
          Uint8Array.of(0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00),
          options.scan,
        ),
    Uint8Array.of(0xff, 0xd9),
    options.trailing ?? new Uint8Array(0),
  );
};

export const text = (value: string): Uint8Array => ascii(value);
export const decode = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes);
