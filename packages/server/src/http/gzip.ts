/**
 * Gzip negotiation for hashed static assets. A text asset (JS, CSS, SVG) goes out gzipped when
 * `Accept-Encoding` lists `gzip` with a quality above zero. The compressed bytes are kept per body,
 * so each asset compresses once per process.
 */
import { gzipSync } from "node:zlib";

const COMPRESSIBLE = /^(?:text\/javascript|text\/css|image\/svg\+xml)(?:;|$)/iu;

/** True when the content type is a text asset that gzip makes smaller. */
export const isCompressible = (contentType: string): boolean =>
  COMPRESSIBLE.test(contentType.trim());

/**
 * True when an `Accept-Encoding` value accepts gzip: `gzip` or `*` with no `q=0`. An explicit
 * `gzip;q=0` refuses gzip even when `*` is listed.
 */
export const acceptsGzip = (acceptEncoding: string | undefined): boolean => {
  if (acceptEncoding === undefined) return false;
  let star = false;
  for (const part of acceptEncoding.split(",")) {
    const [rawName = "", ...params] = part.split(";");
    const name = rawName.trim().toLowerCase();
    const q = params
      .map((param) => param.trim().toLowerCase())
      .find((param) => param.startsWith("q="));
    const quality = q === undefined ? 1 : Number(q.slice(2));
    const accepted = Number.isFinite(quality) && quality > 0;
    if (name === "gzip" || name === "x-gzip") return accepted;
    if (name === "*") star = accepted;
  }
  return star;
};

const cache = new WeakMap<Uint8Array, Uint8Array>();

/** The gzip bytes of `body`, built once per body. */
export const gzipOnce = (body: Uint8Array): Uint8Array => {
  const found = cache.get(body);
  if (found !== undefined) return found;
  const compressed = new Uint8Array(gzipSync(body, { level: 9 }));
  cache.set(body, compressed);
  return compressed;
};
