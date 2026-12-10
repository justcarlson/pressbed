/**
 * Deterministic 1200x630 share-card PNG: a port of `preview_png` and `preview_text` from
 * `tailplan_server.py`. No browser and no image library. The card is an 8-bit grayscale canvas, a
 * framed box, wrapped title text, the brand and the host, drawn from an embedded alpha font.
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { PREVIEW_FONT_ZLIB_BASE64 } from "./preview-font.ts";

export const PREVIEW_WIDTH = 1200;
export const PREVIEW_HEIGHT = 630;

const GLYPH_WIDTH = 40;
const GLYPH_HEIGHT = 80;
const GLYPH_BYTES = GLYPH_WIDTH * GLYPH_HEIGHT;

const PREVIEW_FONT: Uint8Array = new Uint8Array(
  inflateSync(Buffer.from(PREVIEW_FONT_ZLIB_BASE64, "base64")),
);

const TYPOGRAPHY: Readonly<Record<string, string>> = {
  "’": "'",
  "‘": "'",
  "“": '"',
  "”": '"',
  "–": "-",
  "—": "-",
  "…": "...",
  " ": " ",
};

/** Keep supported Latin glyphs; normalize typography, not document metadata. */
export const previewText = (text: string): string => {
  const mapped = Array.from(text, (char) => TYPOGRAPHY[char] ?? char).join("");
  const normalized = mapped.normalize("NFC");
  const glyphs = Array.from(normalized)
    .slice(0, 280)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (code >= 32 && code <= 126) || (code >= 160 && code <= 255) ? char : "?";
    });
  return glyphs
    .join("")
    .split(" ")
    .filter((word) => word !== "")
    .join(" ");
};

/**
 * Port of `textwrap.wrap(text, width, break_long_words=True, break_on_hyphens=False)` for text
 * that holds only single spaces and printable Latin-1 characters.
 */
export const wrapText = (text: string, width: number): ReadonlyArray<string> => {
  const chunks = text
    .split(/( +)/)
    .filter((chunk) => chunk !== "")
    .reverse();
  const lines: Array<string> = [];
  while (chunks.length > 0) {
    const line: Array<string> = [];
    let lineLength = 0;
    const next = chunks[chunks.length - 1] ?? "";
    if (next.trim() === "" && lines.length > 0) {
      chunks.pop();
    }
    while (chunks.length > 0) {
      const chunk = chunks[chunks.length - 1] ?? "";
      if (lineLength + chunk.length > width) {
        break;
      }
      line.push(chunk);
      lineLength += chunk.length;
      chunks.pop();
    }
    const head = chunks[chunks.length - 1];
    if (head !== undefined && head.length > width) {
      const spaceLeft = width < 1 ? 1 : width - lineLength;
      // Python skips an empty piece, so a line that is full keeps no trailing space.
      if (spaceLeft > 0) {
        line.push(head.slice(0, spaceLeft));
        chunks[chunks.length - 1] = head.slice(spaceLeft);
      }
    }
    const last = line[line.length - 1];
    if (last !== undefined && last.trim() === "") {
      line.pop();
    }
    if (line.length > 0) {
      lines.push(line.join(""));
    }
  }
  return lines;
};

const chunkBytes = (kind: string, data: Uint8Array): Uint8Array => {
  const kindBytes = new TextEncoder().encode(kind);
  const body = new Uint8Array(kindBytes.length + data.length);
  body.set(kindBytes, 0);
  body.set(data, kindBytes.length);
  const out = new Uint8Array(4 + body.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(body, 4);
  view.setUint32(4 + body.length, crc32(body));
  return out;
};

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const PNG_MAGIC = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/**
 * Encode 8-bit pixels as a non-interlaced PNG, filter 0 on every row. Color type 0 is gray with
 * one byte a pixel, 2 is RGB with three.
 */
export const encodePixels = (
  width: number,
  height: number,
  pixels: Uint8Array,
  colorType: 0 | 2,
): Uint8Array => {
  const stride = colorType === 2 ? width * 3 : width;
  const scanlines = new Uint8Array(height * (stride + 1));
  for (let row = 0; row < height; row++) {
    scanlines.set(pixels.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  }
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = colorType;
  return concat([
    PNG_MAGIC,
    chunkBytes("IHDR", header),
    chunkBytes("IDAT", deflateSync(scanlines, { level: 6 })),
    chunkBytes("IEND", new Uint8Array(0)),
  ]);
};

/** Render the share card for `title` on `host` as PNG bytes. Pure and deterministic. */
export const previewPng = (title: string, host: string): Uint8Array => {
  const width = PREVIEW_WIDTH;
  const height = PREVIEW_HEIGHT;
  const pixels = new Uint8Array(width * height).fill(252);

  const rect = (x: number, y: number, w: number, h: number, shade: number): void => {
    for (let row = y; row < y + h; row++) {
      pixels.fill(shade, row * width + x, row * width + x + w);
    }
  };

  const drawText = (value: string, startX: number, y: number, size: number): void => {
    const glyphWidth = Math.floor((GLYPH_WIDTH * size) / 64);
    const glyphHeight = Math.floor((GLYPH_HEIGHT * size) / 64);
    let x = startX;
    for (const char of value) {
      const code = char.codePointAt(0) ?? 0;
      const index = code < 127 ? code - 32 : code - 160 + 95;
      for (let dy = 0; dy < glyphHeight; dy++) {
        const yy = y + dy;
        if (yy >= height) {
          break;
        }
        const source = index * GLYPH_BYTES + Math.floor((dy * 64) / size) * GLYPH_WIDTH;
        for (let dx = 0; dx < glyphWidth; dx++) {
          const xx = x + dx;
          if (xx >= width) {
            break;
          }
          const alpha = PREVIEW_FONT[source + Math.floor((dx * 64) / size)] ?? 0;
          const offset = yy * width + xx;
          pixels[offset] = Math.floor(((pixels[offset] ?? 0) * (255 - alpha)) / 255);
        }
      }
      x += glyphWidth;
    }
  };

  rect(106, 40, 1054, 503, 24);
  rect(110, 44, 1046, 495, 235);
  rect(72, 64, 1056, 504, 0);
  rect(76, 68, 1048, 496, 252);

  const cardTitle = previewText(title) || "Untitled document";
  let size = 64;
  let lines: ReadonlyArray<string> = [];
  for (const candidate of [64, 56, 48]) {
    size = candidate;
    lines = wrapText(cardTitle, Math.floor(960 / Math.floor((GLYPH_WIDTH * size) / 64)));
    if (lines.length * Math.floor((size * 5) / 4) <= 350) {
      break;
    }
  }
  const lineHeight = Math.floor((size * 5) / 4);
  const maxLines = Math.floor(350 / lineHeight);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    const tail = kept[kept.length - 1] ?? "";
    kept[kept.length - 1] = `${tail.slice(0, -3)}...`;
    lines = kept;
  }
  lines.forEach((line, row) => drawText(line, 126, 98 + row * lineHeight, size));
  drawText("Pressbed", 128, 494, 28);
  let hostText = previewText(host);
  if (hostText.length > 55) {
    hostText = `${hostText.slice(0, 52)}...`;
  }
  drawText(hostText, 1072 - hostText.length * 13, 497, 22);
  return encodePixels(width, height, pixels, 0);
};
