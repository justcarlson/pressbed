/** Gzip negotiation for hashed static assets: `asset()` and its helpers. */
import { assert, describe, it } from "@effect/vitest";
import { gunzipSync } from "node:zlib";
import { acceptsGzip, isCompressible } from "../src/http/gzip.ts";
import { asset } from "../src/http/reply.ts";
import type { Reply } from "../src/http/context.ts";

const header = (reply: Reply, name: string): string | undefined =>
  reply.headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

const body = new TextEncoder().encode("console.log('pressbed');\n".repeat(64));
const JS = "text/javascript; charset=utf-8";

describe("asset gzip", () => {
  it("sends the exact bytes when Accept-Encoding is absent", () => {
    const reply = asset(body, JS, '"abcd1234"');
    assert.strictEqual(reply.body, body);
    assert.isUndefined(header(reply, "Content-Encoding"));
    assert.strictEqual(header(reply, "Vary"), "Accept-Encoding");
    assert.strictEqual(header(reply, "Content-Length"), String(body.length));
  });

  it("sends the exact bytes when Accept-Encoding has no gzip", () => {
    const reply = asset(body, JS, '"abcd1234"', "br, deflate");
    assert.strictEqual(reply.body, body);
    assert.isUndefined(header(reply, "Content-Encoding"));
  });

  it("gzips JS, CSS and SVG when the client accepts gzip", () => {
    for (const type of [JS, "text/css; charset=utf-8", "image/svg+xml"]) {
      const reply = asset(body, type, '"abcd1234"', "gzip, deflate, br");
      const sent = reply.body;
      assert.isDefined(sent);
      if (sent === undefined) return;
      assert.strictEqual(header(reply, "Content-Encoding"), "gzip");
      assert.strictEqual(header(reply, "ETag"), '"abcd1234-gzip"');
      assert.strictEqual(header(reply, "Vary"), "Accept-Encoding");
      assert.strictEqual(header(reply, "Content-Length"), String(sent.length));
      assert.isBelow(sent.length, body.length);
      assert.deepStrictEqual(new Uint8Array(gunzipSync(sent)), body);
    }
  });

  it("compresses each body once", () => {
    const first = asset(body, JS, '"abcd1234"', "gzip");
    const second = asset(body, JS, '"abcd1234"', "gzip");
    assert.strictEqual(first.body, second.body);
  });

  it("never gzips fonts, and sends no Vary for them", () => {
    const reply = asset(body, "font/woff2", '"abcd1234"', "gzip");
    assert.strictEqual(reply.body, body);
    assert.isUndefined(header(reply, "Content-Encoding"));
    assert.isUndefined(header(reply, "Vary"));
  });

  it("reads quality values", () => {
    assert.isTrue(acceptsGzip("gzip"));
    assert.isTrue(acceptsGzip("GZIP;q=0.5"));
    assert.isTrue(acceptsGzip("br, *"));
    assert.isFalse(acceptsGzip("gzip;q=0"));
    assert.isFalse(acceptsGzip("*, gzip;q=0"));
    assert.isFalse(acceptsGzip("identity"));
    assert.isFalse(acceptsGzip(""));
    assert.isFalse(acceptsGzip(undefined));
  });

  it("knows the compressible types", () => {
    assert.isTrue(isCompressible("text/javascript; charset=utf-8"));
    assert.isTrue(isCompressible("text/css"));
    assert.isTrue(isCompressible("image/svg+xml"));
    assert.isFalse(isCompressible("font/woff2"));
    assert.isFalse(isCompressible("text/html; charset=utf-8"));
  });
});
