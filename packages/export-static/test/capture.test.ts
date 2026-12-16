import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";

import {
  MAX_CAPTURE_BYTES,
  reencodeCapture,
  validateCapture,
  type Capture,
  type RasterHost,
} from "../src/capture.ts";
import { jpeg, png, text } from "./fixtures.ts";

const refusal = (input: unknown): string => {
  const result = validateCapture(input);
  assert.isTrue(Result.isFailure(result), "capture was accepted");
  return Result.isFailure(result) ? result.failure.reason : "";
};

const accepted = (input: unknown): Capture => {
  const result = validateCapture(input);
  assert.isTrue(Result.isSuccess(result), Result.isFailure(result) ? result.failure.reason : "");
  return Result.isSuccess(result)
    ? result.success
    : { mime: "image/png", bytes: new Uint8Array(0), width: 0, height: 0 };
};

describe("capture validator", () => {
  it("accepts a real PNG and a real JPEG and reads their sizes from the header", () => {
    const one = accepted({ mime: "image/png", bytes: png(32, 16) });
    assert.deepStrictEqual([one.width, one.height], [32, 16]);
    const two = accepted({ mime: "image/jpeg", bytes: jpeg(64, 48) });
    assert.deepStrictEqual([two.width, two.height], [64, 48]);
  });

  it("accepts an array buffer as well as a typed array", () => {
    const bytes = png(8, 8);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    assert.strictEqual(accepted({ mime: "image/png", bytes: buffer }).width, 8);
  });

  it("rejects HTML that claims to be a PNG", () => {
    assert.include(
      refusal({ mime: "image/png", bytes: text("<!doctype html><script>alert(1)</script>") }),
      "do not match",
    );
  });

  it("rejects a PNG that claims to be a JPEG, and the other way round", () => {
    assert.include(refusal({ mime: "image/jpeg", bytes: png(8, 8) }), "do not match");
    assert.include(refusal({ mime: "image/png", bytes: jpeg(8, 8) }), "do not match");
  });

  it("rejects a polyglot: a real image with markup after its end", () => {
    assert.isAbove(
      refusal({ mime: "image/png", bytes: png(8, 8, { trailing: text("<script>x</script>") }) })
        .length,
      0,
    );
    assert.isAbove(
      refusal({ mime: "image/jpeg", bytes: jpeg(8, 8, { trailing: text("<html></html>") }) })
        .length,
      0,
    );
  });

  it("rejects a JPEG with a truncated frame header or markup after a real end marker", () => {
    // SOI, then a frame marker whose length says 2 and whose bytes stop at 11.
    const truncated = Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02, 8, 0, 8, 0, 8);
    assert.include(refusal({ mime: "image/jpeg", bytes: truncated }), "segments are broken");
    const cut = jpeg(8, 8).subarray(0, 18);
    assert.include(refusal({ mime: "image/jpeg", bytes: cut }), "segments are broken");
    // The last two bytes are a marker, but the real end of image came first.
    const polyglot = jpeg(8, 8, {
      trailing: Uint8Array.from([...text("<html>x</html>"), 0xff, 0xd9]),
    });
    assert.include(refusal({ mime: "image/jpeg", bytes: polyglot }), "after its end");
  });

  it("rejects a lossless JPEG frame and accepts stuffing and restart markers in a scan", () => {
    assert.include(
      refusal({ mime: "image/jpeg", bytes: jpeg(8, 8, { sof: 0xc3 }) }),
      "segments are broken",
    );
    const scan = Uint8Array.of(0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xff, 0x00, 0x78);
    const real = accepted({ mime: "image/jpeg", bytes: jpeg(8, 8, { scan }) });
    assert.deepStrictEqual([real.width, real.height], [8, 8]);
    const hidden = jpeg(8, 8, {
      scan: Uint8Array.of(0x12, 0xff, 0xd9, ...text("<html>x</html>")),
    });
    assert.include(refusal({ mime: "image/jpeg", bytes: hidden }), "after its end");
  });

  it("rejects SVG or script smuggled inside a text chunk", () => {
    const chunkBody = text("Comment\0<svg onload=alert(1)>");
    const smuggled = png(8, 8, {
      extraChunks: [
        Uint8Array.of(0, 0, 0, chunkBody.length, 0x74, 0x45, 0x58, 0x74, ...chunkBody, 0, 0, 0, 0),
      ],
    });
    assert.include(refusal({ mime: "image/png", bytes: smuggled }), "hides markup");
  });

  it("rejects a plain object posing as a blob, and a wrong mime type", () => {
    assert.isAbove(
      refusal({ mime: "image/png", bytes: { 0: 0x89, 1: 0x50, length: 8 } }).length,
      0,
    );
    assert.isAbove(refusal({ mime: "image/png", bytes: "not bytes" }).length, 0);
    assert.isAbove(refusal({ mime: "image/svg+xml", bytes: png(8, 8) }).length, 0);
    assert.isAbove(refusal({ mime: "text/html", bytes: png(8, 8) }).length, 0);
    assert.isAbove(refusal({ bytes: png(8, 8) }).length, 0);
    assert.isAbove(refusal(null).length, 0);
    assert.isAbove(refusal("image").length, 0);
  });

  it("rejects an empty file and a file over 16 MiB", () => {
    assert.isAbove(refusal({ mime: "image/png", bytes: new Uint8Array(0) }).length, 0);
    const big = new Uint8Array(MAX_CAPTURE_BYTES + 1);
    big.set(png(8, 8));
    assert.include(refusal({ mime: "image/png", bytes: big }), "16 MiB");
  });

  it("rejects a canvas over 16 megapixels and one with no pixels", () => {
    assert.include(refusal({ mime: "image/png", bytes: png(5_000, 5_000) }), "megapixels");
    assert.include(refusal({ mime: "image/png", bytes: png(0, 10) }), "no pixels");
    accepted({ mime: "image/png", bytes: png(4_000, 4_000) });
  });

  it("rejects a PNG whose chunk runs past the end of the file", () => {
    const whole = png(8, 8);
    assert.isAbove(
      refusal({ mime: "image/png", bytes: whole.subarray(0, whole.length - 20) }).length,
      0,
    );
  });
});

const fakeHost = (
  output: { readonly type: string; readonly bytes: Uint8Array },
  size = [8, 8],
): RasterHost => ({
  createImageBitmap: () => Promise.resolve({ width: size[0] ?? 0, height: size[1] ?? 0 }),
  OffscreenCanvas: class {
    getContext() {
      return { fillStyle: "", fillRect() {}, drawImage() {} };
    }
    convertToBlob() {
      return Promise.resolve({
        type: output.type,
        arrayBuffer: () =>
          Promise.resolve(
            output.bytes.buffer.slice(
              output.bytes.byteOffset,
              output.bytes.byteOffset + output.bytes.byteLength,
            ),
          ),
      });
    }
  },
});

const source: Capture = { mime: "image/png", bytes: png(8, 8), width: 8, height: 8 };

describe("OffscreenCanvas re-encode", () => {
  it.effect("returns the decoded pixels as a clean, validated picture", () =>
    Effect.gen(function* () {
      const clean = yield* reencodeCapture(
        fakeHost({ type: "image/jpeg", bytes: jpeg(8, 8) }),
        source,
        "image/jpeg",
      );
      assert.strictEqual(clean.mime, "image/jpeg");
      assert.deepStrictEqual([clean.width, clean.height], [8, 8]);
    }),
  );

  it.effect("fails when the decoded size differs from the header size", () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        reencodeCapture(
          fakeHost({ type: "image/png", bytes: png(8, 8) }, [9, 8]),
          source,
          "image/png",
        ),
      );
      assert.isTrue(Result.isFailure(result));
    }),
  );

  it.effect("fails when the canvas output is not a clean picture", () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        reencodeCapture(
          fakeHost({ type: "image/png", bytes: text("<svg></svg>") }),
          source,
          "image/png",
        ),
      );
      assert.isTrue(Result.isFailure(result));
    }),
  );
});
