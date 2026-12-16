/**
 * The five-tier role ladder: viewer, commenter, interactor, editor, then admin and owner.
 */
import { Schemas } from "@pressbed/core";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthConfig,
  ROLE_RANK,
  canComment,
  canEdit,
  canInteract,
  canView,
  canviTierOf,
  draftRole,
  isOwner,
} from "../src/store/rbac.ts";
import type { Grant } from "../src/store/rbac.ts";

const ROLES = ["viewer", "commenter", "interactor", "editor", "admin", "owner"] as const;
const NOT_ROLES = [null, undefined, "", "root", "toString", "constructor", "__proto__", "Editor"];

describe("role ladder", () => {
  it("ranks the tiers in order", () => {
    assert.deepStrictEqual(
      { ...ROLE_RANK },
      { viewer: 1, commenter: 2, interactor: 3, editor: 4, admin: 5, owner: 6 },
    );
    assert.deepStrictEqual(
      [...Schemas.GRANT_ROLES],
      ["viewer", "commenter", "interactor", "editor"],
    );
  });

  it("each predicate holds from its own tier upward", () => {
    const table = [
      [canView, 0],
      [canComment, 1],
      [canInteract, 2],
      [canEdit, 3],
    ] as const;
    for (const [predicate, first] of table) {
      ROLES.forEach((role, index) => {
        assert.strictEqual(predicate(role), index >= first, `${predicate.name} ${role}`);
      });
    }
  });

  it("owner is exactly the owner", () => {
    for (const role of ROLES) {
      assert.strictEqual(isOwner(role), role === "owner", role);
    }
  });

  it("an unknown, empty or inherited name holds no tier", () => {
    for (const role of NOT_ROLES) {
      for (const predicate of [canView, canComment, canInteract, canEdit, isOwner]) {
        assert.isFalse(predicate(role), `${predicate.name} ${String(role)}`);
      }
      assert.strictEqual(canviTierOf(role), 0, String(role));
    }
  });

  it("maps admin and owner to Canvi tier 5", () => {
    assert.deepStrictEqual(
      ROLES.map((role) => canviTierOf(role)),
      [1, 2, 3, 4, 5, 5],
    );
  });

  it("a commenter or interactor grant gives a draft role below editor", () => {
    const auth = new AuthConfig();
    const draft = { accountId: "owner-acct", visibility: "private" };
    const identity = {
      accountId: "grantee",
      email: "grantee@example.com",
      emailVerified: true,
      policyMatched: true,
    };
    for (const role of ["viewer", "commenter", "interactor", "editor"] as const) {
      const grants: ReadonlyArray<Grant> = [{ type: "email", value: "grantee@example.com", role }];
      const got = draftRole(identity, draft, grants, auth);
      assert.strictEqual(got, role);
      assert.strictEqual(canEdit(got), role === "editor", role);
    }
  });

  it("the best of several grants wins", () => {
    const auth = new AuthConfig();
    const draft = { accountId: "owner-acct", visibility: "private" };
    const identity = {
      accountId: "grantee",
      email: "grantee@example.com",
      emailVerified: true,
      groups: ["eng"],
      policyMatched: true,
    };
    const grants: ReadonlyArray<Grant> = [
      { type: "email", value: "grantee@example.com", role: "commenter" },
      { type: "group", value: "eng", role: "interactor" },
    ];
    assert.strictEqual(draftRole(identity, draft, grants, auth), "interactor");
  });
});
