import { assert, describe, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Context, Deferred, Effect, Fiber, Layer, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { resolveDbPath } from "@pressbed/core/brand";
import { FileSystemBlobStore } from "../src/store/blob-store-fs.ts";
import { sha256Bytes } from "../src/store/blob-store.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Run `body` against a fresh data folder at the fixed test time. */
const withStore = <A, E>(
  body: (store: Store["Service"], dir: string) => Effect.Effect<A, E>,
  capture?: ReturnType<typeof auditCapture>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        return yield* body(store, dir);
      }).pipe(Effect.provide(storeLayer(join(dir, "data"), capture)));
    }),
  );

const publish = (store: Store["Service"], title: string, body: string, extra = {}) =>
  store.upsert({
    html: page(title, body),
    filename: `${title}.html`,
    baseUrl: BASE,
    ...extra,
  });

describe("publish", () => {
  it.effect("writes an immutable 0600 file per version and keeps old bytes", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const first = yield* publish(store, "Plan", "<p>one</p>");
        const id = text(first["draftId"]);
        assert.strictEqual(first["versionNumber"], 1);
        const v1 = readFileSync(join(dir, "data", "drafts", id, "v1.html"), "utf8");
        const second = yield* publish(store, "Plan", "<p>two</p>", { draftId: id });
        assert.strictEqual(second["versionNumber"], 2);
        assert.strictEqual(readFileSync(join(dir, "data", "drafts", id, "v1.html"), "utf8"), v1);
        assert.include(readFileSync(join(dir, "data", "drafts", id, "v2.html"), "utf8"), "two");
        assert.strictEqual(
          statSync(join(dir, "data", "drafts", id, "v2.html")).mode & 0o777,
          0o600,
        );
        const old = yield* store.getPage(id, 1, "");
        assert.include(old?.doc ?? "", "one");
      }),
    ),
  );

  it.effect("replays an idempotent request and rejects a changed one", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const first = yield* publish(store, "Idem", "<p>a</p>", { requestKey: "k1" });
        const replay = yield* publish(store, "Idem", "<p>a</p>", { requestKey: "k1" });
        assert.strictEqual(replay["draftId"], first["draftId"]);
        assert.strictEqual(replay["versionNumber"], 1);
        const clash = yield* Effect.flip(publish(store, "Idem", "<p>b</p>", { requestKey: "k1" }));
        assert.isTrue(Predicate.isTagged(clash, "IdempotencyConflict"));
        const drafts = yield* store.listDrafts("local", BASE, true);
        assert.strictEqual(drafts.length, 1);
      }),
    ),
  );

  it.effect("does not add a version for an identical upload", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const first = yield* publish(store, "Same", "<p>x</p>");
        const again = yield* publish(store, "Same", "<p>x</p>", { draftId: first["draftId"] });
        assert.strictEqual(again["versionNumber"], 1);
      }),
    ),
  );

  it.effect("reserves and resolves slugs", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const reserved = yield* Effect.flip(publish(store, "Admin", "<p>x</p>", { slug: "admin" }));
        assert.isTrue(Predicate.isTagged(reserved, "InvalidInput"));
        const created = yield* publish(store, "Named", "<p>x</p>", { slug: "my-plan" });
        const id = text(created["draftId"]);
        assert.strictEqual((yield* store.findBySlug("my-plan"))?.["draftId"], id);
        assert.strictEqual((yield* store.resolveDraft("my-plan"))?.["draftId"], id);
        assert.strictEqual((yield* store.resolveDraft(id))?.["draftId"], id);
        assert.include(text(created["publicUrl"]), "/d/my-plan");
        // The owner reusing a slug adds a version to that draft.
        const again = yield* publish(store, "Other", "<p>y</p>", { slug: "my-plan" });
        assert.strictEqual(again["draftId"], id);
        assert.strictEqual(again["versionNumber"], 2);
        // Another account cannot take it.
        yield* store.ensureAccount("acct-2", "Two");
        const taken = yield* Effect.flip(
          publish(store, "Mine", "<p>z</p>", { slug: "my-plan", accountId: "acct-2" }),
        );
        assert.isTrue(Predicate.isTagged(taken, "ConflictError"));
      }),
    ),
  );

  it.effect("stores and serves a multi-page folder", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const created = yield* store.upsert({
          files: [
            { path: "index.html", html: page("Site", '<a href="a.html">a</a>') },
            { path: "a.html", html: page("A", "<p>inner aardvark</p>") },
          ],
          baseUrl: BASE,
        });
        const id = text(created["draftId"]);
        const inner = yield* store.getPage(id, null, "a.html");
        assert.include(inner?.doc ?? "", "aardvark");
        assert.isUndefined(yield* store.getPage(id, null, "missing.html"));
        assert.deepStrictEqual([...(yield* store.searchFts("local", "aardvark")).keys()], [id]);
      }),
    ),
  );

  it.effect("rejects a folder without index.html and a bad slug", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const noIndex = yield* Effect.flip(
          store.upsert({
            files: [{ path: "a.html", html: page("A", "<p>a</p>") }],
            baseUrl: BASE,
          }),
        );
        assert.isTrue(Predicate.isTagged(noIndex, "InvalidInput"));
        const badSlug = yield* Effect.flip(
          publish(store, "Bad", "<p>x</p>", { slug: "Not A Slug!" }),
        );
        assert.isTrue(Predicate.isTagged(badSlug, "InvalidInput"));
        assert.strictEqual((yield* store.listDrafts("local", BASE, true)).length, 0);
      }),
    ),
  );
});

describe("draft changes", () => {
  it.effect("favorites, archives and tags a draft", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Mine", "<p>x</p>");
        const id = text(created["draftId"]);
        yield* store.setFavorite("local", id, true);
        yield* store.setTags("local", id, ["Beta", "alpha"]);
        let drafts = yield* store.listDrafts("local", BASE, true);
        assert.deepStrictEqual(drafts[0]?.["tags"], ["alpha", "beta"]);
        assert.isTrue(typeof drafts[0]?.["favoritedAt"] === "string");
        yield* store.patchDraft("local", id, BASE, { addTags: ["gamma"], removeTags: ["beta"] });
        yield* store.setArchived("local", id, true);
        drafts = yield* store.listDrafts("local", BASE, true);
        assert.deepStrictEqual(drafts[0]?.["tags"], ["alpha", "gamma"]);
        assert.isTrue(typeof drafts[0]?.["archivedAt"] === "string");
        yield* store.setFavorite("local", id, false);
        yield* store.setArchived("local", id, false);
        drafts = yield* store.listDrafts("local", BASE, true);
        assert.isNull(drafts[0]?.["favoritedAt"] ?? null);
      }),
    ),
  );

  it.effect("disables, enables and deletes a draft", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Gone", "<p>x</p>", { slug: "gone-soon" });
        const id = text(created["draftId"]);
        yield* store.changeDraft("local", id, "disable", "paused");
        assert.isTrue(typeof (yield* store.resolveDraft(id))?.["disabledAt"] === "string");
        yield* store.changeDraft("local", id, "enable", null);
        assert.isFalse(typeof (yield* store.resolveDraft(id))?.["disabledAt"] === "string");
        yield* store.changeDraft("local", id, "delete", null);
        assert.strictEqual((yield* store.listDrafts("local", BASE, true)).length, 0);
        assert.isUndefined(
          yield* store.searchFts("local", "gone").pipe(Effect.map((hits) => hits.get(id))),
        );
        const again = yield* publish(store, "Reuse", "<p>y</p>", { slug: "gone-soon" });
        assert.include(text(again["publicUrl"]), "/d/gone-soon");
      }),
    ),
  );

  it.effect("keeps one account away from another account's drafts", () =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* store.ensureAccount("acct-2", "Two");
        const created = yield* publish(store, "Private", "<p>x</p>");
        const failure = yield* Effect.flip(
          store.changeDraft("acct-2", text(created["draftId"]), "delete", null),
        );
        assert.isTrue(Predicate.isTagged(failure, "NotFoundError"));
      }),
    ),
  );

  it.effect("applies a bulk action and rejects an unknown one", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const a = yield* publish(store, "A", "<p>a</p>");
        const b = yield* publish(store, "B", "<p>b</p>");
        const ids = [text(a["draftId"]), text(b["draftId"])];
        yield* store.bulkUpdate("local", ids, "favorite", null);
        yield* store.bulkUpdate("local", ids, "add_tag", "bulk");
        const drafts = yield* store.listDrafts("local", BASE, true);
        assert.isTrue(drafts.every((draft) => typeof draft["favoritedAt"] === "string"));
        assert.isTrue(
          drafts.every((draft) => (draft["tags"] as ReadonlyArray<string>).includes("bulk")),
        );
        const failure = yield* Effect.flip(store.bulkUpdate("local", ids, "explode", null));
        assert.isTrue(Predicate.isTagged(failure, "InvalidInput"));
      }),
    ),
  );
});

describe("dashboard", () => {
  it.effect("filters views, tags and operators, and ranks search hits", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const auth = new AuthConfig();
        const a = yield* publish(store, "Roadmap", "<p>quarterly roadmap roadmap roadmap</p>", {
          tags: ["plan"],
        });
        const b = yield* publish(store, "Notes", "<p>one roadmap mention</p>", { tags: ["misc"] });
        const c = yield* publish(store, "Archive me", "<p>old</p>");
        yield* publish(store, "Roadmap", "<p>quarterly roadmap v2</p>", { draftId: a["draftId"] });
        yield* store.setFavorite("local", text(b["draftId"]), true);
        yield* store.setArchived("local", text(c["draftId"]), true);
        const ids = (state: Record<string, unknown>) =>
          (state["drafts"] as ReadonlyArray<Record<string, unknown>>).map((d) =>
            text(d["draftId"]),
          );

        const active = yield* store.queryDashboard(auth, "local", BASE, {});
        assert.sameMembers(ids(active), [text(a["draftId"]), text(b["draftId"])]);
        const archived = yield* store.queryDashboard(auth, "local", BASE, { view: "archived" });
        assert.deepStrictEqual(ids(archived), [text(c["draftId"])]);
        const favs = yield* store.queryDashboard(auth, "local", BASE, { q: "is:fav" });
        assert.deepStrictEqual(ids(favs), [text(b["draftId"])]);
        const tagged = yield* store.queryDashboard(auth, "local", BASE, { q: "tag:plan" });
        assert.deepStrictEqual(ids(tagged), [text(a["draftId"])]);
        const multi = yield* store.queryDashboard(auth, "local", BASE, { q: "v:>1" });
        assert.deepStrictEqual(ids(multi), [text(a["draftId"])]);
        const ranked = yield* store.queryDashboard(auth, "local", BASE, {
          q: "roadmap",
          sort: "relevance",
        });
        assert.sameMembers(ids(ranked), [text(a["draftId"]), text(b["draftId"])]);
        const all = yield* store.queryDashboard(auth, "local", BASE, { view: "all" });
        assert.strictEqual(ids(all).length, 3);
      }),
    ),
  );
});

describe("accounts and credentials", () => {
  it.effect("issues API keys that expire with the clock", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const forever = yield* store.createKey("local", "forever", null);
        const brief = yield* store.createKey("local", "brief", 60);
        const foreverToken = text(forever["token"]);
        const briefToken = text(brief["token"]);
        assert.match(foreverToken, /^pb_/u);
        assert.strictEqual((yield* store.authenticate(briefToken, "boot"))?.["accountId"], "local");
        yield* TestClock.adjust("61 seconds");
        assert.isUndefined(yield* store.authenticate(briefToken, "boot"));
        assert.strictEqual(
          (yield* store.authenticate(foreverToken, "boot"))?.["accountId"],
          "local",
        );
        assert.strictEqual((yield* store.authenticate("boot", "boot"))?.["apiKeyId"], "bootstrap");
        assert.deepStrictEqual(
          (yield* store.listKeys("local")).map((key) => key["name"]),
          ["forever"],
        );
        const keyId = text((forever["apiKey"] as Record<string, unknown>)["id"]);
        yield* store.revokeKey("local", keyId);
        assert.isUndefined(yield* store.authenticate(foreverToken, "boot"));
      }),
    ),
  );

  it.effect("stores only hashes of tokens and sessions", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const key = yield* store.createKey("local", "hash check", null);
        const session = yield* store.createSession({
          accountId: "local",
          authMethod: "oidc",
          csrf: "csrf",
          ttl: 3600,
        });
        const db = new DatabaseSync(join(dir, "data", "pressbed.db"), { readOnly: true });
        const dump = JSON.stringify([
          db.prepare("SELECT * FROM api_keys").all(),
          db.prepare("SELECT * FROM sessions").all(),
        ]);
        db.close();
        assert.notInclude(dump, text(key["token"]));
        assert.notInclude(dump, session);
        assert.strictEqual((yield* store.sessionRecord(session))?.["accountId"], "local");
        yield* store.revokeSession(session);
        assert.isUndefined(yield* store.sessionRecord(session));
      }),
    ),
  );

  it.effect("expires a session with the clock", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const session = yield* store.createSession({
          accountId: "local",
          authMethod: "api_key",
          csrf: "c",
          ttl: 30,
        });
        assert.isDefined(yield* store.sessionRecord(session));
        yield* TestClock.adjust("31 seconds");
        assert.isUndefined(yield* store.sessionRecord(session));
      }),
    ),
  );

  it.effect("links an OIDC principal to an account", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const account = yield* store.identityAccount("eve@github", "Eve", "owner@github");
        const accountId = text(account["accountId"]);
        assert.notStrictEqual(accountId, "local");
        assert.strictEqual(accountId.length, 32);
        const owner = yield* store.identityAccount("Owner@GitHub", "Owner", "owner@github");
        assert.strictEqual(owner["accountId"], "local");
        yield* store.upsertPrincipal({
          issuer: "https://idp.example.com",
          subject: "sub-9",
          accountId,
          email: "Eve@Example.com",
          emailVerified: true,
          displayName: "Eve",
          groups: ["eng"],
          instanceRole: null,
          workspaces: {},
        });
        const found = yield* store.principal("https://idp.example.com", "sub-9");
        assert.strictEqual(found?.["accountId"], accountId);
        assert.strictEqual(found?.["email"], "Eve@Example.com");
        assert.strictEqual((yield* store.listPrincipals()).length, 1);
      }),
    ),
  );

  it.effect("runs the device flow from code to one-time API key", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const started = yield* store.startDeviceLogin("cli");
        const deviceCode = text(started["deviceCode"]);
        const userCode = text(started["userCode"]);
        assert.strictEqual((yield* store.pollDeviceLogin(deviceCode))["status"], "pending");
        assert.isDefined(yield* store.deviceLogin(userCode));
        yield* store.decideDeviceLogin(userCode, "local", true);
        const done = yield* store.pollDeviceLogin(deviceCode);
        assert.strictEqual(done["status"], "approved");
        assert.match(text(done["token"] ?? done["apiKey"]), /^pb_/u);
        assert.strictEqual((yield* store.pollDeviceLogin(deviceCode))["status"], "expired");
      }),
    ),
  );

  it.effect("denies and expires device codes", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const denied = yield* store.startDeviceLogin("cli");
        yield* store.decideDeviceLogin(text(denied["userCode"]), "local", false);
        assert.strictEqual(
          (yield* store.pollDeviceLogin(text(denied["deviceCode"])))["status"],
          "denied",
        );
        const stale = yield* store.startDeviceLogin("cli", 30);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual(
          (yield* store.pollDeviceLogin(text(stale["deviceCode"])))["status"],
          "expired",
        );
      }),
    ),
  );

  it.effect("makes a connect code that signs in once", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const connect = yield* store.createConnectCode("local");
        const code = text(connect["code"]);
        assert.match(code, /^pbc_/u);
        const done = yield* store.pollDeviceLogin(code, "my laptop");
        assert.strictEqual(done["status"], "approved");
      }),
    ),
  );
});

describe("sharing", () => {
  it.effect("adds, lists and removes grants; sets visibility", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Shared", "<p>x</p>");
        const id = text(created["draftId"]);
        yield* store.addGrant(id, "email", "Bob@Example.com", "viewer", "local");
        yield* store.addGrant(id, "email", "bob@example.com", "editor", "local");
        yield* store.addGrant(id, "group", "eng", "viewer", "local");
        const grants = yield* store.listGrants(id);
        assert.deepStrictEqual(
          grants.map((grant) => [grant["type"], grant["value"], grant["role"]]),
          [
            ["email", "bob@example.com", "editor"],
            ["group", "eng", "viewer"],
          ],
        );
        assert.isTrue(yield* store.removeGrant(id, "group", "ENG"));
        assert.isFalse(yield* store.removeGrant(id, "group", "eng"));
        const updated = yield* store.setSharing(id, { visibility: "authenticated" });
        assert.strictEqual(updated["visibility"], "authenticated");
        const recent = yield* store.recentGrantPrincipals("local", 5);
        assert.deepStrictEqual(recent, [["email", "bob@example.com"]]);
        const matches = yield* store.grantsMatching([["email", "bob@example.com"]]);
        assert.isTrue(matches.has(id));
      }),
    ),
  );
});

describe("audit", () => {
  it.effect("keeps the full row in SQLite and emits only the redacted wide event", () => {
    const capture = auditCapture();
    return withStore(
      (store, dir) =>
        Effect.gen(function* () {
          yield* store.audit({
            event: "draft.view",
            actor: { accountId: "local", email: "viewer@example.com" },
            targetType: "draft",
            targetId: "d1",
            detail: { note: "seen" },
          });
          const rows = yield* store.listAudit({ limit: 5 });
          assert.strictEqual(rows.length, 1);
          const db = new DatabaseSync(join(dir, "data", "pressbed.db"), { readOnly: true });
          const dump = JSON.stringify(db.prepare("SELECT * FROM audit_events").all());
          db.close();
          assert.include(dump, "viewer@example.com");
          assert.strictEqual(capture.lines.length, 1);
          const line = capture.lines[0]?.line ?? "";
          assert.notInclude(line, "viewer@example.com");
          assert.include(line, "draft.view");
        }),
      capture,
    );
  });
});

describe("health", () => {
  it.effect("fails readiness when a current file is missing", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Ready", "<p>x</p>");
        yield* store.checkReady;
        const db = new DatabaseSync(join(dir, "data", "pressbed.db"));
        db.exec("UPDATE drafts SET doc = json_set(doc, '$.currentObject', '/nonexistent/v1.html')");
        db.close();
        const failure = yield* Effect.flip(store.checkReady);
        assert.isTrue(Predicate.isTagged(failure, "StorageError"));
        assert.isDefined(created);
      }),
    ),
  );
});

/**
 * A second `Store` over the same data folder, as a second process would open it. Its blob `create`
 * stops at `gate` so a test can let another writer commit between this writer's plan and its write.
 */
const secondStore = (
  dataDir: string,
  gate: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> },
) =>
  Effect.gen(function* () {
    const root = resolve(dataDir);
    const filename = yield* Effect.orDie(resolveDbPath(root)).pipe(
      Effect.provide(NodeServices.layer),
    );
    const files = FileSystemBlobStore(root);
    const layer = Store.layerWith({
      root,
      versions: "pragma",
      blobs: {
        ...files,
        create: (ref, content) =>
          Deferred.succeed(gate.entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate.release)),
            Effect.andThen(files.create(ref, content)),
          ),
      },
    }).pipe(
      Layer.provide(
        Layer.mergeAll(auditCapture().layer, SqliteClient.layer({ filename }).pipe(Layer.orDie)),
      ),
    );
    return Context.get(yield* Layer.build(layer), Store);
  });

describe("two stores on one data folder", () => {
  it.effect("keep both versions intact when they plan the same next version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const data = join(dir, "data");
        yield* Effect.gen(function* () {
          const first = yield* Store;
          const created = yield* publish(first, "Plan", "<p>one</p>");
          const id = text(created["draftId"]);

          const gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          const second = yield* secondStore(data, gate);
          // The second writer plans v2, then parks just before it writes the object.
          const slow = yield* Effect.forkChild(
            publish(second, "Plan", "<p>from the second store</p>", { draftId: id }),
          );
          yield* Deferred.await(gate.entered);
          // The first writer commits v2 while the second is parked.
          const winner = yield* publish(first, "Plan", "<p>from the first store</p>", {
            draftId: id,
          });
          assert.strictEqual(winner["versionNumber"], 2);
          const v2Path = join(data, "drafts", id, "v2.html");
          const committed = readFileSync(v2Path);

          // The stale plan must not overwrite v2. It replans and takes v3.
          yield* Deferred.succeed(gate.release, undefined);
          for (let tick = 0; tick < 20; tick += 1) {
            yield* TestClock.adjust("50 millis");
            yield* Effect.yieldNow;
          }
          const loser = yield* Fiber.join(slow);
          assert.strictEqual(loser["versionNumber"], 3);

          assert.isTrue(committed.equals(readFileSync(v2Path)));
          assert.include(committed.toString("utf8"), "from the first store");
          // `getPage` checks each object against the checksum its version row recorded.
          const v2 = yield* first.getPage(id, 2, "");
          assert.include(v2?.doc ?? "", "from the first store");
          const v3 = yield* first.getPage(id, 3, "");
          assert.include(v3?.doc ?? "", "from the second store");
          assert.strictEqual(sha256Bytes(committed), sha256Bytes(readFileSync(v2Path)));
        }).pipe(Effect.provide(storeLayer(data)));
      }),
    ),
  );
});

describe("FileSystemBlobStore.create", () => {
  it.effect("never replaces a file, accepts an identical one and leaves no temp file", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.scoped(tempDir);
      const root = resolve(dir, "data");
      mkdirSync(join(root, "drafts"), { recursive: true });
      const blobs = FileSystemBlobStore(root);
      const ref = yield* blobs.ref("d1", 2, "index.html");
      assert.isTrue(yield* blobs.create(ref, "<p>first</p>"));
      // The same bytes again are already stored, so a retry is safe.
      assert.isTrue(yield* blobs.create(ref, "<p>first</p>"));
      // A different object is refused, and the stored one is untouched.
      assert.isFalse(yield* blobs.create(ref, "<p>other</p>"));
      assert.strictEqual(readFileSync(ref, "utf8"), "<p>first</p>");
      assert.strictEqual(statSync(ref).mode & 0o777, 0o600);
      writeFileSync(join(root, "marker"), "");
      const names = readdirSync(join(root, "drafts", "d1"));
      assert.deepStrictEqual(names, ["v2.html"]);
    }),
  );
});
