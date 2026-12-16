/** The frame-to-shell message protocol: ops, capabilities and document paths. */
import { assert, describe, it } from "@effect/vitest";
import {
  ALLOWED_OPS,
  CAPABILITIES,
  DOC_PATH_MAX,
  docPathError,
  HELLO,
  isAllowedOp,
  PATH_OPS,
  PORT,
} from "../src/artifacts/protocol.ts";

describe("artifact protocol", () => {
  it("passes the listed ops and drops everything else", () => {
    for (const op of ALLOWED_OPS) {
      assert.isTrue(isAllowedOp(op), op);
    }
    for (const op of ["", "db", "db.drop", "fs.read", "constructor", "__proto__", "toString"]) {
      assert.isFalse(isAllowedOp(op), op);
    }
    for (const value of [undefined, null, 1, {}, ["db.get"], Symbol.iterator]) {
      assert.isFalse(isAllowedOp(value));
    }
  });

  it("owns every op once, in exactly one capability", () => {
    const owned = Object.values(CAPABILITIES).flat();
    assert.deepStrictEqual([...owned].sort(), [...ALLOWED_OPS].sort());
    assert.strictEqual(new Set(owned).size, owned.length);
  });

  it("checks the path of each path op", () => {
    for (const op of PATH_OPS) {
      assert.isTrue(isAllowedOp(op), op);
    }
  });

  it("accepts plain document paths", () => {
    for (const path of ["notes", "notes/today", "a-b/c_d/e.f", "users/u1/prefs", "a:b@c+d/x"]) {
      assert.isUndefined(docPathError(path, "u1"), path);
    }
    assert.isUndefined(docPathError("a/b/c/d/e/f/g/h"));
  });

  it("refuses odd, climbing and over-long paths", () => {
    for (const path of [
      "",
      "/a",
      "a/",
      "a//b",
      "../a",
      "a/../b",
      "./a",
      "a/./b",
      ".hidden",
      "a b",
      "a\\b",
      "a\0b",
      "a/b/c/d/e/f/g/h/i",
      "x".repeat(DOC_PATH_MAX + 1),
    ]) {
      assert.strictEqual(docPathError(path), "bad path", JSON.stringify(path));
    }
    for (const value of [undefined, null, 1, {}, []]) {
      assert.strictEqual(docPathError(value), "bad path");
    }
  });

  it("keeps a leading underscore and other users' folders private", () => {
    assert.strictEqual(docPathError("_meta"), "bad path");
    assert.strictEqual(docPathError("users/other/x", "me"), "private path");
    assert.strictEqual(docPathError("users/me/x", "me"), undefined);
    assert.strictEqual(docPathError("users/me/x"), "private path");
    assert.strictEqual(docPathError("users"), "private path");
  });

  it("names the two handshake messages", () => {
    assert.strictEqual(HELLO, "pressbed:hello");
    assert.strictEqual(PORT, "pressbed:port");
  });
});
