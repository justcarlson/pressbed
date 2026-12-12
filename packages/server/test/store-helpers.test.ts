import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDashboardQuery } from "../src/store/dashboard.ts";
import { AuthConfig, RBACPolicy } from "../src/store/rbac.ts";
import { extractPagesText, extractSearchableText } from "../src/store/search-text.ts";
import { fingerprintText } from "../src/store/util.ts";
import { golden } from "./support/golden.ts";
import { page, tempDir } from "./support/harness.ts";

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

describe("idempotency fingerprint", () => {
  it.effect(
    "serializes values to one stable text: sorted keys, raw non-ASCII, escaped controls",
    () =>
      Effect.sync(() => {
        const values: ReadonlyArray<unknown> = [
          { b: 1, a: [true, null, 1.5, "x"] },
          { text: "café 中文 😀", ctl: "tab\t nl\n del\u007f nul\u0000" },
          { nested: { z: 1, y: { b: "\\u0041", a: "back\\slash" } } },
          [],
          {},
          "plain",
          { n: -0.5, big: 12345678901234, e: 1e21 },
        ];
        const expected = strings(golden("fingerprint", { values }).texts);
        assert.deepStrictEqual(values.map(fingerprintText), expected);
      }),
  );
});

describe("search text extraction", () => {
  const groups: ReadonlyArray<ReadonlyArray<string>> = [
    [page("One", "<p>Hello   <b>wor</b>ld</p><script>hidden()</script><style>.x{}</style>")],
    [
      page("A", "<h1>First</h1>"),
      page("B", "<ul><li>alpha</li><li>beta &amp; gamma</li></ul><!-- no -->"),
    ],
    [page("Entities", "<p>caf&eacute; &#x4e2d; &nbsp;x &lt;tag&gt;</p><textarea>kept</textarea>")],
    [page("Big", `<p>${"word ".repeat(40_000)}</p>`), page("Two", "<p>never reached</p>")],
    [],
  ];

  it.effect("extracts page text under one shared cap", () =>
    Effect.sync(() => {
      const expected = strings(golden("pagesText", { groups }).texts);
      assert.deepStrictEqual(
        groups.map((group) => extractPagesText(group)),
        expected,
      );
    }),
  );

  it.effect("extracts one page", () =>
    Effect.sync(() => {
      const text = extractSearchableText(
        page("T", "<p>Hello   <b>wor</b>ld</p><script>hidden()</script>"),
      );
      assert.include(text, "Hello");
      assert.notInclude(text, "hidden");
    }),
  );
});

describe("dashboard query parser", () => {
  const queries: ReadonlyArray<string> = [
    "is:fav tag:Plan repo:acme/site vis:link ws:eng v:>2 after:2026-01-02 age:<7 roadmap nope:x",
    "after:2026-13-45 before:2026-02-30 before:2024-02-29",
    'NEAR(a b) OR "x" -y *',
    '"exact phrase" tag:q4 tag:"bad tag" is:archived is:unknown',
    "v:>=3 v:<2 v:5 age:>30 age:=1 age:x",
    "caf\u00e9 \u4e2d\u6587 r\u00e9sum\u00e9",
    "ws:UPPER ws:eng-1 repo:" + "r".repeat(101),
    "",
    "   ",
    "!!! ??? ***",
    Array.from({ length: 40 }, (_, i) => `w${i}`).join(" "),
    "x".repeat(900),
  ];

  it.effect("parses operators and the FTS query field for field", () =>
    Effect.sync(() => {
      const expected = golden("parseQuery", { queries }).parsed;
      const actual = queries.map((query) => {
        const parsed = parseDashboardQuery(query);
        return {
          ...parsed,
          is: [...parsed.is].sort(),
        };
      });
      assert.deepStrictEqual(actual, expected);
    }),
  );

  it.effect("quotes FTS syntax so a query cannot inject operators", () =>
    Effect.sync(() => {
      const hostile = parseDashboardQuery('NEAR(a b) OR "x" -y *');
      assert.isFalse(hostile.fts.includes("NEAR("));
      assert.strictEqual(parseDashboardQuery("").fts, "");
    }),
  );
});

describe("RBACPolicy", () => {
  const policy = {
    legacy_workspace: "owner",
    default_workspace: "eng",
    rules: [
      {
        match: { group: "Staff" },
        workspaces: { eng: "viewer" },
      },
      {
        match: { email: "Alice@Example.com" },
        instance_role: "admin",
        workspaces: { eng: "editor", ops: "viewer" },
        default_workspace: "ops",
      },
      { match: { tailscale_login: "bob@github" }, instance_role: "auditor" },
    ],
  };

  it.effect("loads a file and resolves roles from verified claims", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const file = join(dir, "rbac-policy.json");
        writeFileSync(file, JSON.stringify(policy));
        const loaded = yield* RBACPolicy.load(file);
        assert.isTrue(loaded.configured);
        assert.strictEqual(loaded.defaultWorkspace, "eng");

        const alice = loaded.resolve({
          email: "alice@example.com",
          emailVerified: true,
          tailscaleLogin: null,
          groups: ["staff"],
        });
        assert.deepStrictEqual(alice, {
          instanceRole: "admin",
          workspaces: { eng: "editor", ops: "viewer" },
          defaultWorkspace: "ops",
        });
        // An unverified email never matches an email rule.
        const unverified = loaded.resolve({
          email: "alice@example.com",
          emailVerified: false,
          tailscaleLogin: null,
          groups: [],
        });
        assert.isNull(unverified);
        const bob = loaded.resolve({
          email: null,
          emailVerified: false,
          tailscaleLogin: "Bob@GitHub",
          groups: [],
        });
        assert.strictEqual(bob?.instanceRole, "auditor");
        assert.isNull(
          loaded.resolve({ email: null, emailVerified: false, tailscaleLogin: null, groups: [] }),
        );
      }),
    ),
  );

  it.effect("fails on a missing file, bad JSON and unknown fields", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const missing = yield* Effect.flip(RBACPolicy.load(join(dir, "none.json")));
        assert.isTrue(Predicate.isTagged(missing, "PolicyLoadError"));
        const broken = join(dir, "broken.json");
        writeFileSync(broken, "{not json");
        assert.isTrue(
          Predicate.isTagged(yield* Effect.flip(RBACPolicy.load(broken)), "PolicyLoadError"),
        );
        const unknown = join(dir, "unknown.json");
        writeFileSync(unknown, JSON.stringify({ surprise: true }));
        assert.isTrue(
          Predicate.isTagged(yield* Effect.flip(RBACPolicy.load(unknown)), "PolicyLoadError"),
        );
        const noMatch = join(dir, "nomatch.json");
        writeFileSync(noMatch, JSON.stringify({ rules: [{ match: {} }] }));
        assert.isTrue(
          Predicate.isTagged(yield* Effect.flip(RBACPolicy.load(noMatch)), "PolicyLoadError"),
        );
        assert.strictEqual(yield* RBACPolicy.load(null), RBACPolicy.open);
      }),
    ),
  );

  it.effect("gives signed-in users the default workspace when no policy is set", () =>
    Effect.sync(() => {
      const roles = RBACPolicy.open.openRoles();
      assert.deepStrictEqual(roles.workspaces, { owner: "viewer" });
      const auth = new AuthConfig({ maxVisibility: "workspace" });
      assert.deepStrictEqual(auth.allowedVisibilities(), ["private", "workspace"]);
      assert.strictEqual(auth.defaultVisibility, "link");
    }),
  );
});
