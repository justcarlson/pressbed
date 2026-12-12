/**
 * Synthetic media for the seeded library: a one second video, PNG pictures drawn in code and a ZIP
 * with stored entries. Nothing here is a real recording, so a screenshot of it is safe to publish.
 */
import { deflateSync } from "node:zlib";

/** A 160x90 H.264 clip of one second, made with `ffmpeg -f lavfi -i testsrc2`. */
export const CLIP_MP4_BASE64 =
  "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";

export const clipBytes = (): Uint8Array => Uint8Array.from(Buffer.from(CLIP_MP4_BASE64, "base64"));

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, body: Uint8Array): Uint8Array => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(body).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};

export type Rgb = readonly [number, number, number];

/**
 * A PNG of `width` x `height`: a diagonal blend from `from` to `to`, with a few soft bars so a
 * card or a viewer has something to draw. Pure and deterministic.
 */
export const png = (width: number, height: number, from: Rgb, to: Rgb): Uint8Array => {
  const row = 1 + width * 3;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * row] = 0;
    for (let x = 0; x < width; x += 1) {
      const mix = (x / width + y / height) / 2;
      const bar = y > height * 0.18 && y < height * 0.3 && x > width * 0.08 && x < width * 0.55;
      const panel = y > height * 0.42 && y < height * 0.86 && x > width * 0.08 && x < width * 0.92;
      for (let channel = 0; channel < 3; channel += 1) {
        const base = (from[channel] ?? 0) * (1 - mix) + (to[channel] ?? 0) * mix;
        const lift = bar ? 90 : panel ? 28 : 0;
        raw[y * row + 1 + x * 3 + channel] = Math.min(255, Math.round(base + lift));
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array()),
  ]);
};

/** A ZIP of stored (uncompressed) entries. `entries` are `[name, bytes]` pairs. */
export const zip = (entries: ReadonlyArray<readonly [string, Uint8Array]>): Uint8Array => {
  const locals: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const label = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30 + label.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(label.length, 26);
    label.copy(local, 30);
    const central = Buffer.alloc(46 + label.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(label.length, 28);
    central.writeUInt32LE(offset, 42);
    label.copy(central, 46);
    locals.push(local, Buffer.from(data));
    centrals.push(central);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};
