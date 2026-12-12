import { assert, describe, it } from "@effect/vitest";
import { isZipFile } from "../src/archive.ts";

describe("isZipFile", () => {
  it("knows a ZIP by its name or by its type", () => {
    assert.isTrue(isZipFile("bundle.zip", "application/octet-stream"));
    assert.isTrue(isZipFile("BUNDLE.ZIP", undefined));
    assert.isTrue(isZipFile("", "application/zip"));
    assert.isTrue(isZipFile(undefined, "application/x-zip-compressed"));
  });

  it("does not take other files for one", () => {
    assert.isFalse(isZipFile("notes.txt", "text/plain"));
    assert.isFalse(isZipFile("zip", "application/octet-stream"));
    assert.isFalse(isZipFile(".zip", ""));
    assert.isFalse(isZipFile(undefined, undefined));
  });
});
