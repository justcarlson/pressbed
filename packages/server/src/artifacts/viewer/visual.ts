/// <reference lib="dom" />
/**
 * Visual saves. The shell asks the frame for a picture with a one-time nonce and a private
 * `MessagePort`. The frame is not trusted: the shell checks the nonce, validates the bytes (the
 * mime type must match the magic bytes, no hidden markup, size and pixel caps) and draws the
 * picture again through `OffscreenCanvas`, so only decoded pixels reach a file.
 */
import {
  type Capture,
  type RasterHost,
  MAX_CAPTURE_BYTES,
  reencodeCapture,
  validateCapture,
} from "@pressbed/export-static/capture";
import { buildPdf } from "@pressbed/export-static/pdf";
import { Effect, Predicate, Result } from "effect";
import { SHOT, SHOT_NONCE_RE } from "../protocol.ts";

export type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

const refuse = (error: string): Attempt<never> => ({ ok: false, error });

type ImageMime = Capture["mime"];

export interface ShotRequest {
  readonly mime: ImageMime;
  readonly slides: number | undefined;
}

const WAIT_MS = 30_000;
const NONCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

/** A fresh nonce of 24 characters from the platform's random source. */
export const freshNonce = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => NONCE_ALPHABET.charAt(byte % NONCE_ALPHABET.length)).join("");
};

/** A request as the frame page sent it, or the default picture. */
export const readShotRequest = (input: unknown): ShotRequest => {
  const mime = Predicate.isObject(input) ? Reflect.get(input, "mime") : undefined;
  const slides: unknown = Predicate.isObject(input) ? Reflect.get(input, "slides") : undefined;
  return {
    mime: mime === "image/jpeg" ? "image/jpeg" : "image/png",
    slides:
      Predicate.isNumber(slides) && Number.isInteger(slides) && slides > 0 ? slides : undefined,
  };
};

const nonceIn = (data: unknown): string | undefined => {
  const nonce = Predicate.isObject(data) ? Reflect.get(data, "nonce") : undefined;
  return Predicate.isString(nonce) ? nonce : undefined;
};

/** The raw reply of the frame to one request: the message that came back on the private port. */
const askFrame = (
  target: Window,
  request: ShotRequest,
  nonce: string,
  wait: number,
): Promise<Attempt<unknown>> =>
  new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => {
      channel.port1.close();
      resolve(refuse("the page did not answer in time"));
    }, wait);
    channel.port1.onmessage = (event: MessageEvent) => {
      window.clearTimeout(timer);
      channel.port1.close();
      resolve(
        nonceIn(event.data) === nonce
          ? { ok: true, value: event.data }
          : refuse("the answer did not carry the right nonce"),
      );
    };
    target.postMessage(
      {
        type: SHOT,
        nonce,
        mime: request.mime,
        ...(request.slides ? { slides: request.slides } : {}),
      },
      "*",
      [channel.port2],
    );
  });

/** A thin view of `OffscreenCanvas`, so the platform type fits the re-encode contract. */
class Surface {
  readonly #canvas: OffscreenCanvas;
  constructor(width: number, height: number) {
    this.#canvas = new window.OffscreenCanvas(width, height);
  }
  getContext(kind: "2d") {
    const context = this.#canvas.getContext(kind);
    if (context === null) {
      return null;
    }
    return {
      set fillStyle(value: string) {
        context.fillStyle = value;
      },
      get fillStyle(): string {
        return String(context.fillStyle);
      },
      fillRect: (x: number, y: number, width: number, height: number) =>
        context.fillRect(x, y, width, height),
      drawImage: (image: unknown, x: number, y: number) => {
        if (image instanceof ImageBitmap) {
          context.drawImage(image, x, y);
        }
      },
    };
  }
  convertToBlob(options: { readonly type: string; readonly quality?: number }) {
    return this.#canvas.convertToBlob(options);
  }
}

/** The slice of the platform that the re-encode pass uses. A test may swap it. */
export const browserRaster = (): RasterHost => ({
  createImageBitmap: (blob: Blob) => window.createImageBitmap(blob),
  OffscreenCanvas: Surface,
});

type Raster = RasterHost;

/** Validate one capture and draw it again, in the mime type that the caller wants. */
export const clean = (
  input: unknown,
  target: ImageMime,
  raster: Raster,
): Promise<Attempt<Capture>> => {
  const checked = validateCapture(input);
  if (Result.isFailure(checked)) {
    return Promise.resolve(refuse(checked.failure.reason));
  }
  return Effect.runPromise(
    reencodeCapture(raster, checked.success, target).pipe(
      Effect.match({
        onFailure: (failure): Attempt<Capture> => refuse(failure.reason),
        onSuccess: (value): Attempt<Capture> => ({ ok: true, value }),
      }),
    ),
  );
};

const bytesOf = (value: unknown): Uint8Array | undefined => {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return value instanceof Uint8Array ? value : undefined;
};

/** Pictures from the frame, each validated and drawn again. Never trusts the frame's claims. */
export const capturePictures = async (
  target: Window | null,
  request: ShotRequest,
  raster: Raster = browserRaster(),
  wait: number = WAIT_MS,
): Promise<Attempt<ReadonlyArray<Capture>>> => {
  if (target === null) {
    return refuse("the page is not open");
  }
  const nonce = freshNonce();
  if (!SHOT_NONCE_RE.test(nonce)) {
    return refuse("no nonce");
  }
  const reply = await askFrame(target, request, nonce, wait);
  if (!reply.ok) {
    return reply;
  }
  const error = Predicate.isObject(reply.value) ? Reflect.get(reply.value, "error") : undefined;
  if (Predicate.isString(error)) {
    return refuse(error.slice(0, 200));
  }
  const rows: ReadonlyArray<unknown> = Predicate.isObject(reply.value)
    ? Array.isArray(Reflect.get(reply.value, "captures"))
      ? (Reflect.get(reply.value, "captures") as ReadonlyArray<unknown>)
      : [reply.value]
    : [];
  if (rows.length === 0) {
    return refuse("the page sent no picture");
  }
  const pictures: Array<Capture> = [];
  for (const row of rows) {
    const mime = Predicate.isObject(row) ? Reflect.get(row, "mime") : undefined;
    const bytes = Predicate.isObject(row) ? bytesOf(Reflect.get(row, "bytes")) : undefined;
    if (bytes !== undefined && bytes.length > MAX_CAPTURE_BYTES) {
      return refuse("the picture is too large");
    }
    const cleaned = await clean({ mime, bytes }, request.mime, raster);
    if (!cleaned.ok) {
      return cleaned;
    }
    pictures.push(cleaned.value);
  }
  return { ok: true, value: pictures };
};

/** The pictures of a save as one PDF 1.4 file. */
export const pdfOf = (pictures: ReadonlyArray<Capture>): Attempt<Uint8Array> => {
  const built = buildPdf(pictures.map((picture) => ({ mime: picture.mime, bytes: picture.bytes })));
  return Result.isFailure(built)
    ? refuse(built.failure.reason)
    : { ok: true, value: built.success };
};

/** A file name that is safe on every system. */
export const fileName = (title: string, extension: string): string => {
  const stem = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 60);
  return `${stem === "" ? "artifact" : stem}.${extension}`;
};

/** Hand bytes to the browser as a download. */
export const download = (name: string, mime: string, bytes: Uint8Array): void => {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
};
