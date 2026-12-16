import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";

import { buildPdf, MAX_PAGE_POINTS, pageSize, type PdfImage } from "../src/pdf.ts";
import { decode, jpeg, png } from "./fixtures.ts";

const built = (images: ReadonlyArray<PdfImage>): Uint8Array => {
  const result = buildPdf(images);
  assert.isTrue(Result.isSuccess(result), Result.isFailure(result) ? result.failure.reason : "");
  return Result.isSuccess(result) ? result.success : new Uint8Array(0);
};

const asPng = (width: number, height: number): PdfImage => ({
  mime: "image/png",
  bytes: png(width, height),
});
const asJpeg = (width: number, height: number): PdfImage => ({
  mime: "image/jpeg",
  bytes: jpeg(width, height),
});

/** Read the cross-reference table and return the offset of each object. */
const xrefOffsets = (pdf: string): ReadonlyArray<number> => {
  const start = Number(/startxref\n(\d+)\n%%EOF$/.exec(pdf)?.[1]);
  assert.strictEqual(pdf.slice(start, start + 5), "xref\n");
  const lines = pdf.slice(start).split("\n");
  const count = Number(lines[1]?.split(" ")[1]);
  return lines.slice(3, 2 + count).map((line) => {
    assert.match(line, /^\d{10} 00000 n $/);
    return Number(line.slice(0, 10));
  });
};

describe("PDF 1.4 builder", () => {
  it("lays out a single PNG page with exact cross-reference offsets", () => {
    const pdf = decode(built([asPng(640, 480)]));
    assert.isTrue(pdf.startsWith("%PDF-1.4\n"));
    assert.isTrue(pdf.endsWith("%%EOF"));
    const offsets = xrefOffsets(pdf);
    assert.strictEqual(offsets.length, 5);
    offsets.forEach((at, index) => {
      assert.strictEqual(pdf.slice(at, at + `${index + 1} 0 obj`.length), `${index + 1} 0 obj`);
    });
    assert.match(pdf, /trailer\n<< \/Size 6 \/Root 1 0 R >>/);
    assert.include(pdf, "/Type /Catalog");
    assert.include(pdf, "/Count 1");
    assert.include(pdf, "/MediaBox [0 0 480 360]");
    assert.include(pdf, "/Filter /FlateDecode");
    assert.include(pdf, "/Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns 640");
  });

  it("embeds a JPEG untouched behind /DCTDecode", () => {
    const image = asJpeg(800, 600);
    const bytes = built([image]);
    const pdf = decode(bytes);
    assert.include(pdf, "/Subtype /Image /Width 800 /Height 600");
    assert.include(pdf, "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode");
    assert.include(pdf, decode(image.bytes));
  });

  it("builds one page per slide, in order", () => {
    const pdf = decode(built([asJpeg(1280, 720), asJpeg(1000, 500), asJpeg(640, 360)]));
    assert.include(pdf, "/Count 3");
    assert.include(pdf, "/Kids [3 0 R 6 0 R 9 0 R]");
    assert.strictEqual(xrefOffsets(pdf).length, 2 + 3 * 3);
    const boxes = [...pdf.matchAll(/\/MediaBox \[0 0 (\S+) (\S+)\]/g)].map((m) => [m[1], m[2]]);
    assert.deepStrictEqual(boxes, [
      ["960", "540"],
      ["750", "375"],
      ["480", "270"],
    ]);
  });

  it("gives the same bytes for the same pages", () => {
    const pages = [asPng(300, 200), asJpeg(300, 200)];
    assert.deepStrictEqual(built(pages), built(pages));
  });

  it("clamps an oversize page to the viewer limit and keeps the aspect ratio", () => {
    const size = pageSize(60_000, 1_000);
    assert.strictEqual(size.width, MAX_PAGE_POINTS);
    assert.closeTo(size.width / size.height, 60, 1e-9);
    const pdf = decode(built([asJpeg(60_000, 1_000)]));
    assert.include(pdf, `/MediaBox [0 0 ${MAX_PAGE_POINTS} 240]`);
  });

  it("refuses an empty document and images that need a re-encode", () => {
    const empty = buildPdf([]);
    assert.isTrue(Result.isFailure(empty));
    const alpha = buildPdf([{ mime: "image/png", bytes: png(8, 8, { colorType: 6 }) }]);
    assert.isTrue(Result.isFailure(alpha));
    const html = buildPdf([{ mime: "image/png", bytes: new TextEncoder().encode("<html>") }]);
    assert.isTrue(Result.isFailure(html));
    const cmyk = buildPdf([{ mime: "image/jpeg", bytes: jpeg(8, 8, { components: 4 }) }]);
    assert.isTrue(Result.isFailure(cmyk));
  });

  it("refuses a PNG with no end chunk, and a JPEG with a polyglot tail or a lossless frame", () => {
    const whole = png(8, 8);
    const unclosed = buildPdf([{ mime: "image/png", bytes: whole.subarray(0, whole.length - 12) }]);
    assert.isTrue(Result.isFailure(unclosed));
    const tailed = buildPdf([
      {
        mime: "image/jpeg",
        bytes: jpeg(8, 8, {
          trailing: Uint8Array.from([...new TextEncoder().encode("<x>"), 0xff, 0xd9]),
        }),
      },
    ]);
    assert.isTrue(Result.isFailure(tailed));
    const lossless = buildPdf([{ mime: "image/jpeg", bytes: jpeg(8, 8, { sof: 0xc3 }) }]);
    assert.isTrue(Result.isFailure(lossless));
    const truncated = buildPdf([
      {
        mime: "image/jpeg",
        bytes: Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02, 8, 0, 8, 0, 8),
      },
    ]);
    assert.isTrue(Result.isFailure(truncated));
  });

  it("embeds a palette PNG as an indexed image", () => {
    const pdf = decode(built([{ mime: "image/png", bytes: png(4, 4, { colorType: 3 }) }]));
    assert.include(pdf, "/ColorSpace [/Indexed /DeviceRGB 1 <ff00000000ff>]");
  });
});
