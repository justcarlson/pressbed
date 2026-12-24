/**
 * Minimal pure-Node PNG decoder and WCAG 2.1 / OKLab pixel color math for real-screenshot visual
 * verification without external image dependencies.
 */
import { inflateSync } from "node:zlib";

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  /** Row-major RGBA bytes (length = width * height * 4). */
  readonly data: Uint8Array;
}

export type Rgb = readonly [number, number, number];

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Decode an 8-bit non-interlaced RGB or RGBA PNG buffer into flat RGBA pixels. */
export const decodePng = (buf: Uint8Array): DecodedPng => {
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i]) {
      return { width: 0, height: 0, data: new Uint8Array(0) };
    }
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Array<Uint8Array> = [];
  let offset = 8;
  while (offset + 8 <= buf.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      buf[offset + 4] ?? 0,
      buf[offset + 5] ?? 0,
      buf[offset + 6] ?? 0,
      buf[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === "IHDR") {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = buf[dataStart + 8] ?? 0;
      colorType = buf[dataStart + 9] ?? 0;
    } else if (type === "IDAT") {
      idats.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    return { width: 0, height: 0, data: new Uint8Array(0) };
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idats));
  const recon = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++] ?? 0;
    const row = y * stride;
    const prev = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[src++] ?? 0;
      const left = x >= bpp ? (recon[row + x - bpp] ?? 0) : 0;
      const up = y > 0 ? (recon[prev + x] ?? 0) : 0;
      const upLeft = y > 0 && x >= bpp ? (recon[prev + x - bpp] ?? 0) : 0;
      let val = byte;
      if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paeth(left, up, upLeft)) & 0xff;
      recon[row + x] = val;
    }
  }
  const out = new Uint8Array(width * height * 4);
  if (bpp === 4) {
    out.set(recon);
  } else {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      out[j] = recon[i] ?? 0;
      out[j + 1] = recon[i + 1] ?? 0;
      out[j + 2] = recon[i + 2] ?? 0;
      out[j + 3] = 255;
    }
  }
  return { width, height, data: out };
};

export const pixelAt = (img: DecodedPng, x: number, y: number): Rgb => {
  const cx = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  const idx = (cy * img.width + cx) * 4;
  return [img.data[idx] ?? 0, img.data[idx + 1] ?? 0, img.data[idx + 2] ?? 0];
};

/** Sample the median RGB inside a rect (ignoring border/text outliers). */
export const sampleRectMedian = (
  img: DecodedPng,
  x: number,
  y: number,
  w: number,
  h: number,
  insetRatio = 0.15,
): Rgb => {
  const ix = Math.max(1, w * insetRatio);
  const iy = Math.max(1, h * insetRatio);
  const x0 = Math.max(0, Math.floor(x + ix));
  const y0 = Math.max(0, Math.floor(y + iy));
  const x1 = Math.min(img.width - 1, Math.ceil(x + w - ix));
  const y1 = Math.min(img.height - 1, Math.ceil(y + h - iy));
  if (x1 < x0 || y1 < y0) return pixelAt(img, x + w / 2, y + h / 2);
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
  for (let py = y0; py <= y1; py += stepY) {
    for (let px = x0; px <= x1; px += stepX) {
      const idx = (py * img.width + px) * 4;
      rs.push(img.data[idx] ?? 0);
      gs.push(img.data[idx + 1] ?? 0);
      bs.push(img.data[idx + 2] ?? 0);
    }
  }
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = Math.floor(rs.length / 2);
  return [rs[mid] ?? 0, gs[mid] ?? 0, bs[mid] ?? 0];
};

/** Find the pixel inside a rect with the highest deltaE from a reference background color. */
export const sampleRectPeakDiff = (
  img: DecodedPng,
  x: number,
  y: number,
  w: number,
  h: number,
  bg: Rgb,
): { readonly rgb: Rgb; readonly deltaE: number; readonly contrast: number } => {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(img.width - 1, Math.ceil(x + w));
  const y1 = Math.min(img.height - 1, Math.ceil(y + h));
  let bestRgb: Rgb = bg;
  let bestDe = 0;
  let bestCr = 1;
  const stepX = Math.max(1, Math.floor((x1 - x0) / 14));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 14));
  for (let py = y0; py <= y1; py += stepY) {
    for (let px = x0; px <= x1; px += stepX) {
      const idx = (py * img.width + px) * 4;
      const c: Rgb = [img.data[idx] ?? 0, img.data[idx + 1] ?? 0, img.data[idx + 2] ?? 0];
      const de = rgbDeltaE(c, bg);
      if (de > bestDe) {
        bestDe = de;
        bestRgb = c;
        bestCr = rgbContrast(c, bg);
      }
    }
  }
  return { rgb: bestRgb, deltaE: bestDe, contrast: bestCr };
};

const srgbToLin = (v: number): number => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

export const rgbLuminance = ([r, g, b]: Rgb): number =>
  0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b);

export const rgbContrast = (a: Rgb, b: Rgb): number => {
  const la = rgbLuminance(a);
  const lb = rgbLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const rgbToOklab = ([r, g, b]: Rgb): readonly [number, number, number] => {
  const lr = srgbToLin(r);
  const lg = srgbToLin(g);
  const lb = srgbToLin(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

export const rgbDeltaE = (a: Rgb, b: Rgb): number => {
  const [l1, a1, b1] = rgbToOklab(a);
  const [l2, a2, b2] = rgbToOklab(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
};

/** Parse `rgb(...)` or `rgba(...)` computed CSS colors into an RGB tuple. */
export const parseCssRgb = (css: string): Rgb | undefined => {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/iu.exec(css.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
};
