/**
 * RBAC deny-by-default invariants over generated principals and policies.
 *
 * A configured policy (email lists or a policy file) gives no role to a principal it does not
 * name, and never trusts an unverified email: not for an instance role, a workspace role or a
 * per-draft email grant. The email lists and a policy file together fail closed at start.
 */
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import * as fc from "fast-check";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/http/config.ts";
import { AuthConfig, RBACPolicy, canPublish, draftRole } from "../src/store/rbac.ts";
import type { Grant, Identity, ResolveClaims } from "../src/store/rbac.ts";
import { tempDir } from "./support/harness.ts";

const SEED = 20261209;
const run = <T>(arb: fc.Arbitrary<T>, numRuns: number, seed: number) =>
  fc.sample(arb, { numRuns, seed });

const emailArb = fc
  .tuple(fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.stringMatching(/^[a-z]{1,8}$/))
  .map(([local, domain]) => `${local}@${domain}.test`);
/** The same address as a client may send it: any case, with edge whitespace. */
const spelling = (email: string) =>
  fc
    .tuple(
      fc.array(fc.boolean(), { minLength: email.length, maxLength: email.length }),
      fc.constantFrom("", " ", "\t"),
    )
    .map(
      ([flags, pad]) =>
        pad + [...email].map((ch, i) => (flags[i] ? ch.toUpperCase() : ch)).join("") + pad,
    );
const groupsArb = fc.array(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), { maxLength: 3 });
const listsArb = fc.record({
  admins: fc.uniqueArray(emailArb, { maxLength: 4 }),
  viewers: fc.uniqueArray(emailArb, { maxLength: 4 }),
});

const HIDDEN = ["private", "workspace", "authenticated"] as const;
const draft = (visibility: string) => ({
  accountId: "acct-owner",
  visibility,
  workspace: "owner",
});

/** The identity the server builds for a signed-in account from the live policy. */
const identityOf = (policy: RBACPolicy, claims: ResolveClaims): Identity => {
  const roles = policy.resolve(claims);
  return {
    accountId: "acct-caller",
    email: claims.email ?? null,
    emailVerified: claims.emailVerified,
    groups: claims.groups,
    tailscaleLogin: claims.tailscaleLogin ?? null,
    instanceRole: roles?.instanceRole ?? null,
    workspaces: roles?.workspaces ?? {},
    defaultWorkspace: roles?.defaultWorkspace ?? policy.defaultWorkspace,
    policyMatched: roles !== null,
  };
};

/** No role on any non-link draft owned by someone else, and no right to publish. */
const assertLockedOut = (
  policy: RBACPolicy,
  identity: Identity,
  grants: ReadonlyArray<Grant>,
  label: string,
) => {
  const auth = new AuthConfig({ policy, viewerMode: "session" });
  for (const visibility of HIDDEN) {
    assert.isNull(draftRole(identity, draft(visibility), grants, auth), `${label} ${visibility}`);
  }
  assert.isFalse(canPublish(identity, auth), label);
};

const loadWith = (dir: string, environ: Record<string, string>, argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    vi.stubEnv("HOME", join(dir, "home"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return yield* loadConfig(argv, {
      environ: { PRESSBED_DATA_DIR: join(dir, "data"), PRESSBED_TOKEN: "t".repeat(32), ...environ },
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.ensuring(
        Effect.sync(() => {
          vi.unstubAllEnvs();
          stderr.mockRestore();
        }),
      ),
    );
  });

describe("email-list policy denies by default", () => {
  it("an unlisted principal gets no roles and no access to hidden drafts", () => {
    const arb = fc.tuple(listsArb, emailArb, fc.boolean(), groupsArb, fc.option(emailArb));
    for (const [lists, email, verified, groups, login] of run(arb, 200, SEED)) {
      const listed = new Set([...lists.admins, ...lists.viewers]);
      const policy = RBACPolicy.fromEmails(lists);
      const claims = {
        email: listed.has(email) ? `x${email}` : email,
        emailVerified: verified,
        groups,
        tailscaleLogin: login,
      };
      assert.isNull(policy.resolve(claims));
      assert.isNull(policy.resolve({ email: null, emailVerified: true, groups }));
      const grants = [...listed].map((value) => ({ type: "email", value, role: "editor" }));
      assertLockedOut(policy, identityOf(policy, claims), grants, claims.email);
    }
  });

  it("a listed but unverified email gets nothing, in any spelling", () => {
    const arb = listsArb
      .filter((lists) => lists.admins.length + lists.viewers.length > 0)
      .chain((lists) =>
        fc
          .constantFrom(...lists.admins, ...lists.viewers)
          .chain((email) => fc.tuple(fc.constant(lists), fc.constant(email), spelling(email))),
      );
    for (const [[lists, email, sent], groups] of run(fc.tuple(arb, groupsArb), 200, SEED + 1)) {
      const policy = RBACPolicy.fromEmails(lists);
      const claims = { email: sent, emailVerified: false, groups, tailscaleLogin: sent };
      assert.isNull(policy.resolve(claims), sent);
      // The same address verified does match: the denial is the missing verification.
      assert.isNotNull(policy.resolve({ ...claims, emailVerified: true }), sent);
      const grants = [{ type: "email", value: email, role: "editor" }];
      assertLockedOut(policy, identityOf(policy, claims), grants, sent);
    }
  });
});

describe("policy file denies unverified email claims", () => {
  it.effect("email rules in a policy file never match an unverified claim", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const ruleArb = fc.record({
        email: emailArb,
        role: fc.constantFrom("viewer", "editor", "admin"),
        admin: fc.boolean(),
        group: fc.option(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), { nil: undefined }),
      });
      const arb = fc
        .uniqueArray(ruleArb, { minLength: 1, maxLength: 4, selector: (rule) => rule.email })
        .chain((rules) =>
          fc.tuple(
            fc.constant(rules),
            fc.constantFrom(...rules).chain((rule) => spelling(rule.email)),
          ),
        );
      let index = 0;
      for (const [rules, sent] of run(arb, 40, SEED + 2)) {
        const file = join(dir, `policy-${index++}.json`);
        const allGroups = rules.flatMap((rule) => (rule.group === undefined ? [] : [rule.group]));
        writeFileSync(
          file,
          JSON.stringify({
            default_workspace: "team",
            rules: rules.map((rule) => ({
              match:
                rule.group === undefined
                  ? { email: rule.email }
                  : { email: rule.email, group: rule.group },
              workspaces: { team: rule.role },
              ...(rule.admin ? { instance_role: "admin" } : {}),
            })),
          }),
        );
        const policy = yield* RBACPolicy.load(file);
        assert.isTrue(policy.configured);
        const claims = { email: sent, emailVerified: false, groups: allGroups };
        assert.isNull(policy.resolve(claims), sent);
        const grants = rules.map((rule) => ({ type: "email", value: rule.email, role: "editor" }));
        const identity = identityOf(policy, claims);
        const auth = new AuthConfig({ policy, viewerMode: "session" });
        assert.isNull(draftRole(identity, draft("private"), grants, auth), sent);
        assert.isNull(draftRole(identity, draft("authenticated"), grants, auth), sent);
      }
    }),
  );
});

describe("email lists and a policy file fail closed together", () => {
  it.effect("any non-empty list plus a policy file is a usage error", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const policyFile = join(dir, "rbac.json");
      writeFileSync(policyFile, JSON.stringify({ rules: [] }));
      const arb = fc.record({
        lists: listsArb.filter((lists) => lists.admins.length + lists.viewers.length > 0),
        prefix: fc.constantFrom("PRESSBED_", "TAILPLAN_"),
        viaFlag: fc.boolean(),
      });
      for (const { lists, prefix, viaFlag } of run(arb, 20, SEED + 3)) {
        const environ: Record<string, string> = {
          ...(lists.admins.length > 0 ? { [`${prefix}ADMIN_EMAILS`]: lists.admins.join(",") } : {}),
          ...(lists.viewers.length > 0
            ? { [`${prefix}VIEWER_EMAILS`]: lists.viewers.join(" , ") }
            : {}),
          ...(viaFlag ? {} : { PRESSBED_RBAC_POLICY_FILE: policyFile }),
        };
        const argv = viaFlag ? ["--rbac-policy-file", policyFile] : [];
        const error = yield* Effect.flip(loadWith(dir, environ, argv));
        assert.strictEqual(error.exitCode, 2, JSON.stringify(environ));
      }
    }),
  );
});
