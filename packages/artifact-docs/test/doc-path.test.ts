import { assert, describe, it } from "@effect/vitest";

import { isPrivatePath, parseDocPath, ruleFor } from "../src/doc-path.ts";
import type { DocPath } from "../src/doc-path.ts";

const parsed = (path: string): DocPath => {
  const result = parseDocPath(path);
  assert.isTrue(result.ok, path);
  return result.ok ? result.value : { kind: "plain", path };
};

describe("document paths", () => {
  it("classifies each namespace", () => {
    assert.strictEqual(parsed("todo/list").kind, "plain");
    assert.strictEqual(parsed("_comments/c1").kind, "comment");
    assert.strictEqual(parsed("_chats/a").kind, "chat");
    const user = parsed("users/acct-1/prefs");
    assert.strictEqual(user.kind, "user");
    assert.strictEqual(user.principal, "acct-1");
  });

  it("refuses traversal, control characters and malformed names", () => {
    const refused = [
      "",
      "../x",
      "a/../b",
      "a/./b",
      "a//b",
      "/abs",
      "a/",
      "a\\b",
      "a\0b",
      "a\nb",
      "a%zz",
      "_hidden/x",
      ".dot",
      "_comments",
      "_comments/a b",
      "users",
      "users/me",
      "users/../x/y",
      "a/b/c/d/e/f/g/h/i",
      "x".repeat(513),
    ];
    for (const path of refused) {
      assert.isFalse(parseDocPath(path).ok, JSON.stringify(path));
    }
  });

  it("gives each namespace its role", () => {
    assert.deepEqual(ruleFor(parsed("todo/list")), {
      read: "view",
      write: "interact",
      ownOnly: false,
    });
    assert.deepEqual(ruleFor(parsed("_comments/c1")), {
      read: "view",
      write: "comment",
      ownOnly: false,
    });
    assert.deepEqual(ruleFor(parsed("_chats/a")), {
      read: "owner",
      write: "owner",
      ownOnly: false,
    });
    assert.deepEqual(ruleFor(parsed("users/me/p")), { read: "view", write: "view", ownOnly: true });
  });

  it("keeps system and per-user paths out of snapshots and search", () => {
    assert.isTrue(isPrivatePath("_comments/c1"));
    assert.isTrue(isPrivatePath("_chats/a"));
    assert.isTrue(isPrivatePath("users/me/p"));
    assert.isFalse(isPrivatePath("todo/list"));
    assert.isFalse(isPrivatePath("usersx/a"));
  });
});
