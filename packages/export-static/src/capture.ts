/**
 * The capture validator for visual saves.
 *
 * A frame returns image bytes over a message port. The host never trusts them: the claimed mime
 * type must match the magic bytes, the file must be structurally closed, the size and pixel count
 * must stay under the caps, and no markup may hide inside. A second pass re-encodes the bytes
 * through `OffscreenCanvas` so only decoded pixels leave.
 */
import { Effect, Predicate, Result } from "effect";
import { jpegFrame, pngInfo, sniffImage, type ImageMime } from "./image.ts";

export const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
export const MAX_CAPTURE_PIXELS = 16_000_000;

export interface CaptureError {
  readonly _tag: "CaptureError";
  readonly reason: string;
}

export interface Capture {
  readonly mime: ImageMime;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

const rejected = (reason: string): CaptureError => ({ _tag: "CaptureError", reason });
const failure = (reason: string): Result.Result<never, CaptureError> =>
  Result.fail(rejected(reason));

/** Markup that must never ride inside image bytes, compared without case. */
const SMUGGLED: ReadonlyArray<string> = [
  "<script",
  "<svg",
  "<html",
  "<!doctype",
  "<iframe",
  "<?xml",
  "javascript:",
];

const needleBytes = (needle: string): ReadonlyArray<number> =>
  Array.from(needle, (char) => char.charCodeAt(0));

const NEEDLES = SMUGGLED.map(needleBytes);

/** True when the ASCII needle appears in the bytes, ignoring ASCII case. */
const containsAscii = (bytes: Uint8Array, needle: ReadonlyArray<number>): boolean => {
  const first = needle[0] ?? 0;
  const last = bytes.length - needle.length;
  for (let at = 0; at <= last; at += 1) {
    if (((bytes[at] ?? 0) | 0x20) === first) {
      let hit = true;
      for (let k = 1; k < needle.length; k += 1) {
        if (((bytes[at + k] ?? 0) | 0x20) !== needle[k]) {
          hit = false;
          break;
        }
      }
      if (hit) return true;
    }
  }
  return false;
};

/** Accept a typed array or an array buffer. Anything else is not image data. */
const toBytes = (value: unknown): Uint8Array | undefined => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return undefined;
};

const dimensionsOf = (
  mime: ImageMime,
  bytes: Uint8Array,
): Result.Result<{ readonly width: number; readonly height: number }, CaptureError> => {
  if (mime === "image/png") {
    const info = pngInfo(bytes);
    if (info === undefined) return failure("PNG chunks are broken");
    if (!info.closed) return failure("PNG has data after its end or no end chunk");
    return Result.succeed({ width: info.width, height: info.height });
  }
  const frame = jpegFrame(bytes);
  if (frame === undefined) return failure("JPEG segments are broken");
  if (frame.endsAt !== bytes.length) {
    return failure("JPEG has data after its end or no end marker");
  }
  return Result.succeed({ width: frame.width, height: frame.height });
};

/**
 * Validate a message from a frame. The input is untyped on purpose: a spoofed or plain-object
 * blob, a mime type that does not match the magic bytes, an oversize file, a huge canvas and
 * hidden markup all fail here.
 */
export const validateCapture = (input: unknown): Result.Result<Capture, CaptureError> => {
  if (!Predicate.isObject(input)) return failure("capture is not an object");
  const claimed: unknown = Reflect.get(input, "mime");
  const bytes = toBytes(Reflect.get(input, "bytes"));
  if (claimed !== "image/png" && claimed !== "image/jpeg") {
    return failure("capture mime must be image/png or image/jpeg");
  }
  if (bytes === undefined) return failure("capture bytes are not a byte array");
  if (bytes.length === 0) return failure("capture is empty");
  if (bytes.length > MAX_CAPTURE_BYTES) return failure("capture is over 16 MiB");
  const sniffed = sniffImage(bytes);
  if (sniffed !== claimed) return failure("capture bytes do not match the claimed mime type");
  const size = dimensionsOf(sniffed, bytes);
  if (Result.isFailure(size)) return Result.fail(size.failure);
  const { width, height } = size.success;
  if (width < 1 || height < 1) return failure("capture has no pixels");
  if (width * height > MAX_CAPTURE_PIXELS) return failure("capture is over 16 megapixels");
  if (NEEDLES.some((needle) => containsAscii(bytes, needle))) {
    return failure("capture hides markup");
  }
  return Result.succeed({ mime: sniffed, bytes, width, height });
};

/** The slice of `OffscreenCanvas` and `createImageBitmap` that the re-encode pass uses. */
export interface RasterHost {
  readonly createImageBitmap: (
    blob: Blob,
  ) => Promise<{ readonly width: number; readonly height: number; readonly close?: () => void }>;
  readonly OffscreenCanvas: new (
    width: number,
    height: number,
  ) => {
    getContext(kind: "2d"): {
      fillStyle: string;
      fillRect(x: number, y: number, width: number, height: number): void;
      drawImage(image: unknown, x: number, y: number): void;
    } | null;
    convertToBlob(options: {
      readonly type: string;
      readonly quality?: number;
    }): Promise<{ readonly type: string; arrayBuffer(): Promise<ArrayBufferLike> }>;
  };
}

const rasterFailure = (reason: string) => () => rejected(reason);

/**
 * Decode a validated capture and draw it again. The output holds decoded pixels only, with no
 * metadata, no trailing bytes and no markup, and it passes `validateCapture` too. A JPEG target
 * paints a white page first, so transparent pixels do not turn black.
 */
export const reencodeCapture = (
  host: RasterHost,
  capture: Capture,
  target: ImageMime,
): Effect.Effect<Capture, CaptureError> =>
  Effect.gen(function* () {
    const decoded = yield* Effect.tryPromise({
      try: () =>
        host.createImageBitmap(new Blob([new Uint8Array(capture.bytes)], { type: capture.mime })),
      catch: rasterFailure("capture does not decode"),
    });
    if (decoded.width !== capture.width || decoded.height !== capture.height) {
      return yield* Effect.fail(rejected("decoded size differs from the header size"));
    }
    const canvas = new host.OffscreenCanvas(decoded.width, decoded.height);
    const context = canvas.getContext("2d");
    if (context === null) return yield* Effect.fail(rejected("no 2d context"));
    if (target === "image/jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, decoded.width, decoded.height);
    }
    context.drawImage(decoded, 0, 0);
    decoded.close?.();
    const blob = yield* Effect.tryPromise({
      try: () => canvas.convertToBlob({ type: target, quality: 0.92 }),
      catch: rasterFailure("re-encode failed"),
    });
    const buffer = yield* Effect.tryPromise({
      try: () => blob.arrayBuffer(),
      catch: rasterFailure("re-encode could not be read"),
    });
    const clean = validateCapture({ mime: blob.type, bytes: new Uint8Array(buffer) });
    if (Result.isFailure(clean)) return yield* Effect.fail(clean.failure);
    return clean.success;
  });
