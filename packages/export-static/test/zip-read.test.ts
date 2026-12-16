import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";

import { buildZip, readZip } from "../src/zip.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const file = (path: string, body: string) => ({ path, bytes: enc.encode(body) });

const built = (...files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): Uint8Array => {
  const zip = buildZip(files);
  if (Result.isFailure(zip)) return assert.fail(zip.failure.reason);
  return zip.success;
};

const refusal = (zip: Uint8Array): string => {
  const read = readZip(zip);
  return Result.isFailure(read) ? read.failure.reason : assert.fail("the archive was accepted");
};

describe("readZip", () => {
  it("returns the files that buildZip wrote, in order", () => {
    const read = readZip(
      built(file("index.html", "<p>é</p>"), file("a/b.txt", ""), file("c", "x")),
    );
    if (Result.isFailure(read)) return assert.fail(read.failure.reason);
    assert.deepStrictEqual(
      read.success.map((entry) => [entry.path, dec.decode(entry.bytes)]),
      [
        ["index.html", "<p>é</p>"],
        ["a/b.txt", ""],
        ["c", "x"],
      ],
    );
  });

  it("refuses a flipped body byte by its CRC", () => {
    const zip = built(file("a.txt", "hello"));
    zip[30 + "a.txt".length] = (zip[30 + "a.txt".length] ?? 0) ^ 0xff;
    assert.include(refusal(zip), "CRC");
  });

  it("refuses a compressed entry", () => {
    const zip = built(file("a.txt", "hello"));
    const view = new DataView(zip.buffer);
    const central = view.getUint32(zip.length - 22 + 16, true);
    view.setUint16(central + 10, 8, true);
    assert.include(refusal(zip), "compressed");
  });

  it("refuses an entry name that climbs out of the archive", () => {
    const zip = built(file("aa/b", "x"));
    const view = new DataView(zip.buffer);
    const central = view.getUint32(zip.length - 22 + 16, true);
    zip.set(enc.encode(".."), central + 46);
    assert.include(refusal(zip), "unsafe path");
  });

  it("refuses bytes that are not a ZIP", () => {
    assert.include(
      refusal(enc.encode("not a zip at all, but long enough to hold an end")),
      "end record",
    );
    assert.include(refusal(new Uint8Array(3)), "too short");
  });
});
