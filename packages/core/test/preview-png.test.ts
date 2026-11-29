import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { previewPng, previewText, wrapText } from "../src/preview-png.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

const Fixture = Schema.Struct({
  version: Schema.Number,
  cases: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      input: Schema.Struct({ title: Schema.String, host: Schema.String }),
      expected: Schema.Struct({
        bytes: Schema.Number,
        sha256: Schema.String,
        width: Schema.Number,
        height: Schema.Number,
        pixelSha256: Schema.String,
      }),
    }),
  ),
});
const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(Fixture));

const decodeWraps = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
);

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Decode a non-interlaced 8-bit grayscale PNG and hash header fields plus raw pixels. */
const pixelSha256 = (png: Uint8Array): string => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  const idat: Array<Uint8Array> = [];
  let width = 0;
  let height = 0;
  let depth = 0;
  let color = 0;
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const kind = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (kind === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      depth = body[8] ?? 0;
      color = body[9] ?? 0;
    } else if (kind === "IDAT") {
      idat.push(body);
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rows = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (width + 1)] ?? 0;
    assert.strictEqual(filter, 0, "this port writes filter 0 only");
    rows.set(raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)), y * width);
  }
  const head = new Uint8Array(10);
  const headView = new DataView(head.buffer);
  headView.setUint32(0, width);
  headView.setUint32(4, height);
  head[8] = depth;
  head[9] = color;
  return sha256(Buffer.concat([head, rows]));
};

describe("preview-png parity", () => {
  const fixture = decodeFixture(
    readFileSync(join(REPO_ROOT, "tests", "fixtures", "effect_parity", "preview_png.json"), "utf8"),
  );

  it("has the expected corpus size", () => {
    assert.strictEqual(fixture.cases.length, 10);
  });

  for (const testCase of fixture.cases) {
    it(`matches Python for ${testCase.id}`, () => {
      const png = previewPng(testCase.input.title, testCase.input.host);
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      assert.strictEqual(view.getUint32(16), testCase.expected.width);
      assert.strictEqual(view.getUint32(20), testCase.expected.height);
      assert.strictEqual(pixelSha256(png), testCase.expected.pixelSha256);
    });
  }
});

describe("preview text helpers", () => {
  it("normalizes typography and replaces unsupported glyphs", () => {
    assert.strictEqual(previewText("“Hi” — it’s…"), '"Hi" - it\'s...');
    assert.strictEqual(previewText("\u{1f600} x"), "? x");
    assert.strictEqual(previewText("  a \t b  "), "a ? b");
  });

  it("wraps like textwrap with long-word breaks", () => {
    assert.deepStrictEqual(wrapText("aaaaaaaaaa bb", 4), ["aaaa", "aaaa", "aa", "bb"]);
    assert.deepStrictEqual(wrapText("one two three", 7), ["one two", "three"]);
  });

  it("drops the space before a long word that starts on a full line", () => {
    assert.deepStrictEqual(wrapText(`${"a".repeat(23)} ${"x".repeat(40)}`, 24), [
      "a".repeat(23),
      "x".repeat(24),
      "x".repeat(16),
    ]);
  });

  it("matches textwrap.wrap on generated text", () => {
    let state = 20261129;
    const next = (bound: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state % bound;
    };
    const cases = Array.from({ length: 3000 }, () => {
      const words = Array.from({ length: 1 + next(8) }, () =>
        "abcdef".charAt(next(6)).repeat(1 + next(40)),
      );
      return [words.join(" "), 1 + next(30)] as const;
    });
    const run = spawnSync(
      "python3",
      ["-I", join(import.meta.dirname, "support", "py_wrap_oracle.py")],
      {
        input: JSON.stringify(cases),
        encoding: "utf8",
      },
    );
    assert.strictEqual(run.status, 0, run.stderr);
    const expected = decodeWraps(run.stdout);
    const mismatches = cases.flatMap(([text, width], index) =>
      JSON.stringify(wrapText(text, width)) === JSON.stringify(expected[index])
        ? []
        : [`${JSON.stringify([text, width])}`],
    );
    assert.deepStrictEqual(mismatches.slice(0, 3), []);
  });
});
