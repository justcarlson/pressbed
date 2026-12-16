/**
 * A pure PDF 1.4 builder for saved visuals.
 *
 * The builder lays out one Catalog, one Pages node and, for each image, one Page, one content
 * stream and one Image XObject. A JPEG goes in as `/DCTDecode`. A non-interlaced 8-bit PNG without
 * alpha goes in as `/FlateDecode` with a PNG predictor. The output has no clock, no random id and
 * no host path, so the same input gives the same bytes.
 */
import { Result } from "effect";
import { jpegFrame, pngInfo, type ImageMime } from "./image.ts";

/** The largest page side that PDF viewers accept, in points. */
export const MAX_PAGE_POINTS = 14_400;
/** One CSS pixel is 0.75 points. */
const POINTS_PER_PIXEL = 0.75;

export type PdfImageMime = ImageMime;

export interface PdfImage {
  readonly mime: PdfImageMime;
  readonly bytes: Uint8Array;
}

export interface PdfError {
  readonly _tag: "PdfError";
  readonly reason: string;
}

const failure = (reason: string): Result.Result<never, PdfError> =>
  Result.fail({ _tag: "PdfError", reason });

interface ImageObject {
  readonly width: number;
  readonly height: number;
  /** The image dictionary entries after `/Width` and `/Height`. */
  readonly dictionary: string;
  readonly data: Uint8Array;
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const PNG_COMPONENTS: Readonly<Record<number, number>> = { 0: 1, 2: 3 };

const readPng = (bytes: Uint8Array): Result.Result<ImageObject, PdfError> => {
  const info = pngInfo(bytes);
  if (info === undefined) return failure("not a PNG");
  if (!info.closed) return failure("PNG has data after its end or no end chunk");
  const { width, height, bitDepth, colorType, interlace, palette } = info;
  if (width < 1 || height < 1) return failure("PNG has no dimensions");
  if (info.data.length === 0) return failure("PNG has no image data");
  if (interlace !== 0) return failure("interlaced PNG: re-encode as JPEG first");
  if (bitDepth !== 8) return failure("PNG bit depth must be 8: re-encode as JPEG first");
  const deflated = concat(info.data);
  if (colorType === 3) {
    if (palette === undefined || palette.length === 0 || palette.length % 3 !== 0) {
      return failure("PNG palette is missing");
    }
    const hex = Array.from(palette, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return Result.succeed({
      width,
      height,
      dictionary:
        `/ColorSpace [/Indexed /DeviceRGB ${palette.length / 3 - 1} <${hex}>] ` +
        `/BitsPerComponent 8 /Filter /FlateDecode ` +
        `/DecodeParms << /Predictor 15 /Colors 1 /BitsPerComponent 8 /Columns ${width} >>`,
      data: deflated,
    });
  }
  const colors = PNG_COMPONENTS[colorType];
  if (colors === undefined) return failure("PNG has alpha: re-encode as JPEG first");
  return Result.succeed({
    width,
    height,
    dictionary:
      `/ColorSpace ${colors === 1 ? "/DeviceGray" : "/DeviceRGB"} /BitsPerComponent 8 ` +
      `/Filter /FlateDecode ` +
      `/DecodeParms << /Predictor 15 /Colors ${colors} /BitsPerComponent 8 /Columns ${width} >>`,
    data: deflated,
  });
};

const readJpeg = (bytes: Uint8Array): Result.Result<ImageObject, PdfError> => {
  const frame = jpegFrame(bytes);
  if (frame === undefined) return failure("not a JPEG");
  if (frame.endsAt !== bytes.length) {
    return failure("JPEG has data after its end or no end marker");
  }
  if (frame.precision !== 8) return failure("JPEG precision must be 8");
  if (frame.width < 1 || frame.height < 1) return failure("JPEG has no dimensions");
  if (frame.components !== 1 && frame.components !== 3) {
    return failure("JPEG must be gray or RGB: re-encode it first");
  }
  return Result.succeed({
    width: frame.width,
    height: frame.height,
    dictionary:
      `/ColorSpace ${frame.components === 1 ? "/DeviceGray" : "/DeviceRGB"} ` +
      `/BitsPerComponent 8 /Filter /DCTDecode`,
    data: bytes,
  });
};

const readImage = (image: PdfImage): Result.Result<ImageObject, PdfError> =>
  image.mime === "image/png" ? readPng(image.bytes) : readJpeg(image.bytes);

/** Format a point value with at most two decimals and no exponent. */
const points = (value: number): string => {
  const text = value.toFixed(2);
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
};

/** The page size in points for a pixel size, clamped so no side passes the viewer limit. */
export const pageSize = (
  width: number,
  height: number,
): { readonly width: number; readonly height: number } => {
  const wide = width * POINTS_PER_PIXEL;
  const tall = height * POINTS_PER_PIXEL;
  const scale = Math.min(1, MAX_PAGE_POINTS / wide, MAX_PAGE_POINTS / tall);
  return { width: wide * scale, height: tall * scale };
};

const encoder = new TextEncoder();
const ascii = (text: string): Uint8Array => encoder.encode(text);

const stream = (dictionary: string, data: Uint8Array): Uint8Array =>
  concat([ascii(`${dictionary}\nstream\n`), data, ascii("\nendstream")]);

/**
 * Build a PDF with one page for each image. A single-page document passes one image.
 * The result fails when a page list is empty or an image cannot go in without re-encoding.
 */
export const buildPdf = (images: ReadonlyArray<PdfImage>): Result.Result<Uint8Array, PdfError> => {
  if (images.length === 0) return failure("a PDF needs at least one page");
  const objects: Array<Uint8Array> = [];
  const kids: Array<string> = [];
  for (const [index, image] of images.entries()) {
    const read = readImage(image);
    if (Result.isFailure(read)) return failure(`page ${index + 1}: ${read.failure.reason}`);
    const { width, height, dictionary, data } = read.success;
    const size = pageSize(width, height);
    const pageObject = 3 + index * 3;
    kids.push(`${pageObject} 0 R`);
    const content = ascii(`q ${points(size.width)} 0 0 ${points(size.height)} 0 0 cm /Im0 Do Q`);
    objects.push(
      ascii(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${points(size.width)} ${points(size.height)}] ` +
          `/Resources << /XObject << /Im0 ${pageObject + 2} 0 R >> >> /Contents ${pageObject + 1} 0 R >>`,
      ),
      stream(`<< /Length ${content.length} >>`, content),
      stream(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ${dictionary} ` +
          `/Length ${data.length} >>`,
        data,
      ),
    );
  }
  const all: ReadonlyArray<Uint8Array> = [
    ascii("<< /Type /Catalog /Pages 2 0 R >>"),
    ascii(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`),
    ...objects,
  ];
  const parts: Array<Uint8Array> = [
    ascii("%PDF-1.4\n"),
    Uint8Array.of(0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a),
  ];
  let offset = parts.reduce((sum, part) => sum + part.length, 0);
  const offsets: Array<number> = [];
  for (const [index, body] of all.entries()) {
    offsets.push(offset);
    const piece = concat([ascii(`${index + 1} 0 obj\n`), body, ascii("\nendobj\n")]);
    parts.push(piece);
    offset += piece.length;
  }
  const entries = offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(
    ascii(
      `xref\n0 ${all.length + 1}\n0000000000 65535 f \n${entries}` +
        `trailer\n<< /Size ${all.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF`,
    ),
  );
  return Result.succeed(concat(parts));
};
