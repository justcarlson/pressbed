import { assert, describe, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import {
  DraftId,
  DraftRecord,
  GrantInput,
  RESERVED_SLUGS,
  RbacPolicy,
  Slug,
  UploadRequest,
  decodeRbacPolicy,
  normalizeGrant,
  normalizeTags,
  normalizeUserCode,
  pagePathProblem,
  revokeValue,
  slugProblem,
} from "../src/schemas.ts";

const ok = <A, I>(schema: Schema.Codec<A, I>, value: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(schema)(value));

describe("slugs", () => {
  it("accepts 3-40 chars of a-z, 0-9 and inner hyphens", () => {
    assert.isTrue(ok(Slug, "my-plan"));
    assert.isTrue(ok(Slug, "a1b"));
    for (const bad of [
      "ab",
      "-ab",
      "ab-",
      "A-b-c",
      "ab--cd",
      "a".repeat(41),
      "abcdef123456",
      "admin",
    ]) {
      assert.isFalse(ok(Slug, bad), bad);
    }
  });

  it("reserves every action and route name", () => {
    assert.strictEqual(RESERVED_SLUGS.size, 35);
    for (const name of ["tailplan", "postplan", "taildoc", "share", "sharing", "tags", "d"]) {
      assert.isTrue(RESERVED_SLUGS.has(name), name);
    }
    assert.strictEqual(slugProblem("sharing"), '"sharing" is reserved.');
    assert.isUndefined(slugProblem("my-plan"));
  });
});

describe("draft ids, tags and pages", () => {
  it("checks draft ids", () => {
    assert.isTrue(ok(DraftId, "abc123def456"));
    assert.isFalse(ok(DraftId, "ABC123"));
    assert.isFalse(ok(DraftId, "abc12"));
  });

  it("normalizes tags like Python", () => {
    assert.deepStrictEqual(normalizeTags([" B ", "a", "b"]), ["a", "b"]);
    assert.isUndefined(normalizeTags(["bad tag"]));
    assert.isUndefined(normalizeTags("a"));
    assert.isUndefined(normalizeTags(Array.from({ length: 11 }, (_, i) => `t${i}`)));
    assert.strictEqual(
      normalizeTags(
        Array.from({ length: 11 }, (_, i) => `t${i}`),
        null,
      )?.length,
      11,
    );
    assert.deepStrictEqual(normalizeTags(null), []);
  });

  it("checks page paths", () => {
    assert.isUndefined(pagePathProblem("index.html"));
    assert.isUndefined(pagePathProblem("docs/a-b.html"));
    assert.isDefined(pagePathProblem("share.html"));
    assert.isDefined(pagePathProblem("../x.html"));
    assert.isDefined(pagePathProblem("a.txt"));
    assert.isDefined(pagePathProblem(`${"a/".repeat(6)}b.html`));
  });
});

describe("grants", () => {
  it("normalizes grant values", () => {
    assert.deepStrictEqual(normalizeGrant("email", " Alice@Example.COM "), {
      ok: true,
      value: "alice@example.com",
    });
    assert.deepStrictEqual(normalizeGrant("group", "/Eng/Core"), { ok: true, value: "eng/core" });
    assert.isFalse(normalizeGrant("email", "alice@github").ok);
    assert.isTrue(normalizeGrant("tailscale_login", "alice@github").ok);
    assert.isFalse(normalizeGrant("workspace", "Bad Name").ok);
    assert.isFalse(normalizeGrant("nope", "x").ok);
    assert.isFalse(normalizeGrant("email", "a\u0000@b.co").ok);
    assert.deepStrictEqual(revokeValue("email", " Legacy@Host "), {
      ok: true,
      value: "legacy@host",
    });
  });

  it("decodes grant inputs", () => {
    assert.isTrue(ok(GrantInput, { type: "email", value: "a@b.co", role: "viewer" }));
    assert.isFalse(ok(GrantInput, { type: "email", value: "a@b", role: "viewer" }));
    assert.isFalse(ok(GrantInput, { type: "email", value: "a@b.co", role: "admin" }));
  });
});

describe("rbac policy", () => {
  const rule = {
    match: { email: "A@B.co" },
    instance_role: "admin",
    workspaces: { owner: "editor" },
  };

  it("decodes a valid policy", () => {
    assert.isTrue(ok(RbacPolicy, { legacy_workspace: "owner", rules: [rule] }));
    assert.isTrue(ok(RbacPolicy, {}));
  });

  it("rejects ambiguous personal bindings and shared rules that name a private workspace", () => {
    const binding = {
      issuer: "https://id.example.com",
      subject: "writer",
      workspace: "owner",
      account_id: "local",
    };
    const personal = { bindings: [binding] };
    assert.isTrue(ok(RbacPolicy, { personal_workspaces: personal }));
    assert.isFalse(ok(RbacPolicy, { personal_workspaces: personal, rules: [rule] }));
    const other = { ...binding, subject: "other", workspace: "notes", account_id: "ab".repeat(16) };
    for (const invalid of [
      { ...personal, group: "members" },
      { ...personal, grants_file: "/run/grants.json" },
      { ...personal, mcp_resource: "https://docs.example.com/mcp?extra" },
      { bindings: [{ ...binding, required_groups: ["members"] }] },
      { bindings: [binding, { ...other, subject: binding.subject }] },
      { bindings: [binding, { ...other, workspace: binding.workspace }] },
      { bindings: [binding, { ...other, account_id: binding.account_id }] },
      { bindings: [{ ...binding, workspace: "personal-writer" }] },
    ]) {
      assert.isFalse(ok(RbacPolicy, { personal_workspaces: invalid }));
    }
  });

  it("refuses unknown fields and bad rules", () => {
    assert.isTrue(Result.isFailure(decodeRbacPolicy({ extra: 1 })));
    assert.isFalse(ok(RbacPolicy, { rules: [{ match: {} }] }));
    assert.isFalse(ok(RbacPolicy, { rules: [{ match: { email: "alice@github" } }] }));
    assert.isFalse(ok(RbacPolicy, { rules: [{ match: { group: "g" }, instance_role: "root" }] }));
    assert.isFalse(
      ok(RbacPolicy, { rules: [{ match: { group: "g" }, workspaces: { Bad: "viewer" } }] }),
    );
    assert.isFalse(
      ok(RbacPolicy, { rules: [{ match: { group: "g" }, workspaces: { w: "owner" } }] }),
    );
    assert.isFalse(ok(RbacPolicy, { rules: [{ match: { group: " " } }] }));
    assert.isFalse(ok(RbacPolicy, { default_workspace: "UPPER" }));
  });
});

describe("uploads and codes", () => {
  it("decodes an upload request", () => {
    assert.isTrue(ok(UploadRequest, { html: "<p>x</p>", slug: "my-plan", visibility: "link" }));
    assert.isFalse(ok(UploadRequest, { html: "x", slug: "admin" }));
    assert.isFalse(ok(UploadRequest, { html: "x", visibility: "public" }));
    assert.isFalse(ok(UploadRequest, { pages: [{ path: "share.html", html: "x" }] }));
  });

  it("normalizes user codes", () => {
    assert.strictEqual(normalizeUserCode("bcdf ghjk"), "BCDF-GHJK");
    assert.strictEqual(normalizeUserCode("BCDF-GHJK"), "BCDF-GHJK");
    assert.isUndefined(normalizeUserCode("AEIO-AEIO"));
    assert.isUndefined(normalizeUserCode("BCDF"));
    assert.isUndefined(normalizeUserCode(42));
  });
});

describe("draft records", () => {
  const version = { versionNumber: 1, fileSha256: "b".repeat(64), fileSize: 10 };
  it("accepts only positive whole-number version keys", () => {
    const decode = Schema.decodeUnknownResult(DraftRecord);
    const base = { fileSha256: "a".repeat(64), latestVersionNumber: 1 };
    assert.isTrue(Result.isSuccess(decode({ ...base, versions: {} })));
    assert.isTrue(
      Result.isSuccess(decode({ ...base, versions: { "1": version, "123456789": version } })),
    );
    for (const key of ["0", "01", "-1", "1.5", "a", "", "1234567890"]) {
      assert.isTrue(Result.isFailure(decode({ ...base, versions: { [key]: version } })), key);
    }
  });
});
