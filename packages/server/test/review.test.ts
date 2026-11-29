/**
 * Tests added after the cross-family review: deleted drafts, bad ISO dates, the readiness check,
 * the read helpers and the role rules.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { AuthConfig, draftRole } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import { expiredIso, parseIsoMillis } from "../src/store/util.ts";
import { BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const withStore = <A, E>(body: (store: Store["Service"], dataDir: string) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      const data = join(dir, "data");
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        return yield* body(store, data);
      }).pipe(Effect.provide(storeLayer(data)));
    }),
  );

const publish = (store: Store["Service"], title: string, extra = {}) =>
  store.upsert({
    html: page(title, `<p>${title} body</p>`),
    filename: `${title}.html`,
    baseUrl: BASE,
    ...extra,
  });

const setDoc = (dataDir: string, sql: string): void => {
  const db = new DatabaseSync(join(dataDir, "pressbed.db"));
  db.exec(sql);
  db.close();
};

describe("resolveDraft", () => {
  it.effect("returns a live draft by id or slug and nothing for a deleted one", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Resolve", { slug: "resolve-me" });
        const id = text(created["draftId"]);
        assert.strictEqual((yield* store.resolveDraft(id))?.["draftId"], id);
        assert.strictEqual((yield* store.resolveDraft("resolve-me"))?.["draftId"], id);
        yield* store.changeDraft("local", id, "delete", null);
        assert.isUndefined(yield* store.resolveDraft(id));
        assert.isUndefined(yield* store.resolveDraft("resolve-me"));
      }),
    ),
  );
});

describe("ISO dates", () => {
  it("rejects a field that is out of range, like Python fromisoformat", () => {
    for (const bad of [
      "2026-13-01T00:00:00Z",
      "2026-99-99T00:00:00Z",
      "2027-02-30T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00+24:00",
    ]) {
      assert.isUndefined(parseIsoMillis(bad), bad);
      assert.isTrue(expiredIso(bad, FIXED_NOW), bad);
    }
    assert.strictEqual(parseIsoMillis("2024-02-29T00:00:00Z"), Date.parse("2024-02-29T00:00:00Z"));
    assert.isFalse(expiredIso("2999-01-01T00:00:00Z", FIXED_NOW));
  });
});

describe("checkReady", () => {
  it.effect("fails for a draft with no object or a missing one", () =>
    withStore((store, data) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Ready");
        yield* store.checkReady;
        setDoc(data, "UPDATE drafts SET doc = json_set(doc, '$.currentObject', null)");
        const empty = yield* Effect.flip(store.checkReady);
        assert.isTrue(Predicate.isTagged(empty, "StorageError"));
        setDoc(
          data,
          `UPDATE drafts SET doc = json_set(doc, '$.currentObject', '${join(data, "drafts", "nope.html")}')`,
        );
        const missing = yield* Effect.flip(store.checkReady);
        assert.isTrue(Predicate.isTagged(missing, "StorageError"));
        rmSync(join(data, "drafts", text(created["draftId"])), { recursive: true, force: true });
      }),
    ),
  );
});

describe("read helpers", () => {
  it.effect("reports a custom URL as available, yours, taken or unavailable", () =>
    withStore((store) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* store.slugStatus("fresh-slug", "local"))["status"], "available");
        yield* publish(store, "Slugged", { slug: "fresh-slug" });
        assert.strictEqual((yield* store.slugStatus("fresh-slug", "local"))["status"], "yours");
        assert.strictEqual((yield* store.slugStatus("fresh-slug", "acct-2"))["status"], "taken");
        assert.strictEqual((yield* store.slugStatus("A", "local"))["status"], "unavailable");
      }),
    ),
  );

  it.effect("reads the source and the detail of a live draft, not a deleted one", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Detail");
        const id = text(created["draftId"]);
        const source = yield* store.getSource(id, "local");
        assert.include(JSON.stringify(source), "Detail body");
        const detail = yield* store.draftDetail("local", id, BASE);
        assert.strictEqual((detail["draft"] as Record<string, unknown>)["draftId"], id);
        const any = yield* store.draftDetailAny(id, BASE);
        assert.strictEqual((any["draft"] as Record<string, unknown>)["draftId"], id);
        const foreign = yield* Effect.flip(store.draftDetail("acct-2", id, BASE));
        assert.isTrue(Predicate.isTagged(foreign, "NotFoundError"));
        yield* store.changeDraft("local", id, "delete", null);
        assert.isUndefined(yield* store.getSource(id, "local"));
        const gone = yield* Effect.flip(store.draftDetailAny(id, BASE));
        assert.isTrue(Predicate.isTagged(gone, "NotFoundError"));
      }),
    ),
  );
});

describe("sessions", () => {
  it.effect("revokes the sessions of a principal and of an IdP session", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const issuer = "https://idp.example.com";
        // A session of a principal is live only while the principal row has the same epoch.
        const make = (subject: string, idpSessionId: string) =>
          Effect.gen(function* () {
            yield* store.upsertPrincipal({
              issuer,
              subject,
              accountId: "local",
              email: null,
              emailVerified: false,
              displayName: null,
              groups: [],
              instanceRole: null,
              workspaces: {},
            });
            return yield* store.createSession({
              accountId: "local",
              authMethod: "oidc",
              csrf: "c",
              ttl: 3600,
              issuer,
              subject,
              idpSessionId,
            });
          });
        const first = yield* make("sub-1", "idp-1");
        const second = yield* make("sub-2", "idp-2");
        const third = yield* make("sub-3", "idp-3");
        assert.strictEqual(yield* store.revokePrincipalSessions(issuer, { subject: "sub-1" }), 1);
        assert.isUndefined(yield* store.sessionRecord(first));
        assert.isDefined(yield* store.sessionRecord(second));
        assert.strictEqual(
          yield* store.revokePrincipalSessions(issuer, { idpSessionId: "idp-2" }),
          1,
        );
        assert.isUndefined(yield* store.sessionRecord(second));
        assert.isDefined(yield* store.sessionRecord(third));
        assert.strictEqual(
          yield* store.revokePrincipalSessions("https://other.example.com", { subject: "sub-3" }),
          0,
        );
      }),
    ),
  );
});

describe("draftRole", () => {
  const draft = { draftId: "abc", accountId: "local", visibility: "link" };

  it("gives the owner the owner role and an anonymous viewer the link role", () => {
    const auth = new AuthConfig();
    assert.strictEqual(draftRole({ accountId: "local" }, draft, [], auth), "owner");
    assert.strictEqual(draftRole(null, draft, [], auth), "viewer");
    assert.isNull(draftRole(null, { ...draft, visibility: "private" }, [], auth));
  });

  it("refuses an anonymous viewer when viewers must sign in", () => {
    const auth = new AuthConfig({ viewerMode: "session" });
    assert.isNull(draftRole(null, draft, [], auth));
  });

  it("honours a grant for a verified email and ignores an unverified one", () => {
    const auth = new AuthConfig();
    const private_ = { ...draft, visibility: "private" };
    const grants = [{ type: "email", value: "bob@example.com", role: "editor" }];
    const verified = {
      accountId: "acct-2",
      email: "bob@example.com",
      emailVerified: true,
    };
    assert.strictEqual(draftRole(verified, private_, grants, auth), "editor");
    assert.isNull(draftRole({ ...verified, emailVerified: false }, private_, grants, auth));
  });
});

describe("workspace names that match Object.prototype", () => {
  const stranger = { accountId: "acct-2", workspaces: { alpha: "viewer" } };
  const draft = { draftId: "abc", accountId: "local", visibility: "private", workspace: "alpha" };
  const auth = new AuthConfig();

  it("does not grant access through a workspace grant named after a prototype property", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const grants = [{ type: "workspace", value: name, role: "viewer" }];
      assert.isNull(draftRole(stranger, { ...draft, workspace: "other" }, grants, auth), name);
      assert.isNull(draftRole({ accountId: "acct-2" }, draft, grants, auth), name);
    }
  });

  it("does not make a draft in such a workspace visible to a non-member", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      const inside = { ...draft, visibility: "workspace", workspace: name };
      assert.isNull(draftRole(stranger, inside, [], auth), name);
    }
  });

  it("still grants a real workspace grant", () => {
    const grants = [{ type: "workspace", value: "alpha", role: "editor" }];
    assert.strictEqual(draftRole(stranger, draft, grants, auth), "editor");
  });
});

describe("legacy metadata.json", () => {
  it.live("fails closed and creates no database", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const data = join(dir, "legacy");
        mkdirSync(data, { recursive: true });
        writeFileSync(join(data, "metadata.json"), '{"drafts": {}}');
        const failure = yield* Effect.flip(
          Effect.gen(function* () {
            const store = yield* Store;
            return store.root;
          }).pipe(Effect.provide(storeLayer(data))),
        );
        assert.isTrue(Predicate.isTagged(failure, "StorageError"));
        assert.deepStrictEqual(
          readdirSync(data).filter((name) => name.includes(".db")),
          [],
        );
        assert.deepStrictEqual(readdirSync(data), ["metadata.json"]);
      }),
    ),
  );
});
