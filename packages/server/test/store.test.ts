import { assert, describe, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Context, Deferred, Effect, Fiber, Layer, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { resolveDbPath } from "@pressbed/core/brand";
import { FileSystemBlobStore } from "../src/store/blob-store-fs.ts";
import { sha256Bytes } from "../src/store/blob-store.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { LEASE_SECONDS, toSeconds } from "../src/store/content.ts";
import { HITS_FROM, HITS_SQL, nameLike } from "../src/store/dashboard.ts";
import { neighbourSql } from "../src/store/drafts.ts";
import { Store } from "../src/store/store.ts";
import { compareText } from "../src/store/util.ts";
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

/** Publish `count` drafts one second apart, newest last. */
const publishMany = (store: Store["Service"], count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) =>
      Effect.gen(function* () {
        const doc = yield* publish(store, `Item ${index}`, `<p>item ${index}</p>`);
        yield* TestClock.adjust("1 second");
        return text(doc["draftId"]);
      }),
    { concurrency: 1 },
  );

/** Make drafts files, so the asset viewer's arrows may reach them (a doc is never a neighbour). */
const asFiles = (store: Store["Service"], ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) =>
    store.db.run("UPDATE drafts SET kind = 'file' WHERE draft_id = ?", [id]),
  );

describe("dashboard pages and caches", () => {
  it.effect("pages the list in SQL and reports total, offset, limit and hasMore", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const auth = new AuthConfig();
        const ids = yield* publishMany(store, 5);
        const newest = [...ids].reverse();
        const titles = (state: Record<string, unknown>) =>
          (state["drafts"] as ReadonlyArray<Record<string, unknown>>).map((d) =>
            text(d["draftId"]),
          );
        const first = yield* store.queryDashboard(auth, "local", BASE, { limit: 2, offset: 0 });
        assert.deepStrictEqual(titles(first), newest.slice(0, 2));
        assert.strictEqual(first["total"], 5);
        assert.strictEqual(first["offset"], 0);
        assert.strictEqual(first["limit"], 2);
        assert.strictEqual(first["hasMore"], true);
        const last = yield* store.queryDashboard(auth, "local", BASE, { limit: 2, offset: 4 });
        assert.deepStrictEqual(titles(last), newest.slice(4));
        assert.strictEqual(last["hasMore"], false);
        const everything = yield* store.queryDashboard(auth, "local", BASE, {});
        assert.deepStrictEqual(titles(everything), newest);
        assert.strictEqual(everything["limit"], null);
        assert.strictEqual(everything["total"], 5);
        assert.strictEqual(everything["hasMore"], false);
        const counts = everything["counts"] as Record<string, number>;
        assert.strictEqual(counts["active"], 5);
        assert.strictEqual(counts["shared"], 0);
      }),
    ),
  );

  it.effect("bumps the catalog generation on a write and serves fresh counts after it", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const auth = new AuthConfig();
        const [id] = yield* publishMany(store, 2);
        const before = store.catalogGeneration;
        const warm = yield* store.queryDashboard(auth, "local", BASE, {});
        // A read does not move the generation.
        assert.strictEqual(store.catalogGeneration, before);
        assert.strictEqual((warm["counts"] as Record<string, number>)["favorites"], 0);
        yield* store.setFavorite("local", text(id), true);
        assert.isAbove(store.catalogGeneration, before);
        const fresh = yield* store.queryDashboard(auth, "local", BASE, {});
        assert.strictEqual((fresh["counts"] as Record<string, number>)["favorites"], 1);
        const mid = store.catalogGeneration;
        yield* store.invalidateCatalog;
        assert.isAbove(store.catalogGeneration, mid);
      }),
    ),
  );

  it.effect("finds the newer and older neighbour of a draft by two lookups", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const [oldest, middle, newest] = yield* publishMany(store, 3);
        yield* asFiles(store, [oldest, middle, newest].map(text));
        const around = yield* store.adjacentDrafts("local", text(middle), BASE);
        assert.strictEqual(around.prev?.ref, text(newest));
        assert.strictEqual(around.prev?.title, "Item 2");
        assert.strictEqual(around.next?.ref, text(oldest));
        const top = yield* store.adjacentDrafts("local", text(newest), BASE);
        assert.isNull(top.prev);
        assert.strictEqual(top.next?.ref, text(middle));
        const missing = yield* store.adjacentDrafts("local", "nope", BASE);
        assert.deepStrictEqual(missing, { prev: null, next: null });
        const stranger = yield* store.adjacentDrafts("other", text(middle), BASE);
        assert.deepStrictEqual(stranger, { prev: null, next: null });
        // A trashed neighbour is skipped.
        yield* store.trashDraft("local", text(newest));
        const skipped = yield* store.adjacentDrafts("local", text(middle), BASE);
        assert.isNull(skipped.prev);
      }),
    ),
  );

  it.effect("pages listDrafts without decoding the rest", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const ids = yield* publishMany(store, 4);
        const page = yield* store.listDrafts("local", BASE, false, { limit: 2, offset: 1 });
        assert.deepStrictEqual(
          page.map((draft) => text(draft["draftId"])),
          [ids[2], ids[1]],
        );
      }),
    ),
  );
});

describe("adjacent drafts", () => {
  it.effect("finds the live neighbours of a draft, and none for an unknown one", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const ids = yield* publishMany(store, 3);
        yield* asFiles(store, ids);
        const middle = yield* store.adjacentDrafts("local", text(ids[1]), BASE);
        // The list shows the newest first, so the newer neighbour is `prev`.
        assert.strictEqual(middle.prev?.ref, ids[2]);
        assert.strictEqual(middle.next?.ref, ids[0]);
        const newest = yield* store.adjacentDrafts("local", text(ids[2]), BASE);
        assert.isNull(newest.prev);
        assert.strictEqual(newest.next?.ref, ids[1]);
        const unknown = yield* store.adjacentDrafts("local", "nope", BASE);
        assert.deepStrictEqual(unknown, { prev: null, next: null });
      }),
    ),
  );

  it.effect("reaches every asset that shares one updated_at, in one stable order", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const ids = yield* publishMany(store, 4);
        yield* asFiles(store, ids);
        yield* store.db.run("UPDATE drafts SET updated_at = '2026-06-01T00:00:00Z'", []);
        const tops: Array<string> = [];
        for (const id of ids) {
          const around = yield* store.adjacentDrafts("local", text(id), BASE);
          if (around.prev === null) tops.push(text(id));
        }
        // Exactly one asset has nothing newer, though all four are equally new.
        assert.strictEqual(tops.length, 1);
        const down: Array<string> = [tops[0] ?? ""];
        for (;;) {
          const around = yield* store.adjacentDrafts("local", down.at(-1) ?? "", BASE);
          if (around.next === null) break;
          down.push(around.next.ref);
          assert.isAtMost(down.length, ids.length, down.join(" "));
        }
        assert.deepStrictEqual([...down].sort(), ids.map(text).sort());
        // Going back up visits the same rows in the opposite order.
        const up: Array<string> = [down.at(-1) ?? ""];
        for (;;) {
          const around = yield* store.adjacentDrafts("local", up.at(-1) ?? "", BASE);
          if (around.prev === null) break;
          up.push(around.prev.ref);
          assert.isAtMost(up.length, ids.length, up.join(" "));
        }
        assert.deepStrictEqual(up, [...down].reverse());
      }),
    ),
  );

  it.effect("keeps the asset viewer arrows on files, media and sites, never on a doc", () =>
    withStore((store) =>
      Effect.gen(function* () {
        // Oldest to newest: doc A, file B, doc C, media D.
        const [a, b, c, d] = yield* publishMany(store, 4);
        yield* store.db.run("UPDATE drafts SET kind = 'file' WHERE draft_id = ?", [text(b)]);
        yield* store.db.run("UPDATE drafts SET kind = 'media' WHERE draft_id = ?", [text(d)]);
        const file = yield* store.adjacentDrafts("local", text(b), BASE);
        assert.strictEqual(file.prev?.ref, d);
        assert.strictEqual(file.prev?.url, `${BASE}/f/${d}`);
        assert.isNull(file.next);
        const media = yield* store.adjacentDrafts("local", text(d), BASE);
        assert.isNull(media.prev);
        assert.strictEqual(media.next?.ref, b);
        // Doc A is older and doc C sits between the assets: no arrow leaves the viewer for a doc.
        const refs: ReadonlyArray<string | undefined> = [file.prev?.ref, media.next?.ref];
        assert.notInclude(refs, a);
        assert.notInclude(refs, c);
      }),
    ),
  );
});

describe("search query plans", () => {
  const plan = (store: Store["Service"], sql: string, params: ReadonlyArray<string>) =>
    Effect.map(
      store.db.all<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, [...params]),
      (rows) => rows.map((row) => row.detail),
    );

  it.effect("walks the hits first and finds each draft by its primary key", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const details = yield* plan(
          store,
          `${HITS_SQL}SELECT COUNT(*) AS n FROM ${HITS_FROM} WHERE d.deleted_at IS NULL`,
          ['[["a",1]]'],
        );
        const hits = details.findIndex((detail) => /^SCAN h\b/u.test(detail));
        const drafts = details.findIndex((detail) => /^SEARCH d USING .*draft_id=\?/u.test(detail));
        assert.isAtLeast(hits, 0, details.join("\n"));
        assert.isAbove(drafts, hits, details.join("\n"));
        assert.isFalse(details.some((detail) => /^SCAN d\b/u.test(detail)));
      }),
    ),
  );

  it.effect("uses the trigram index for a plain word, and escapes only a wildcard word", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const plain = nameLike("report");
        assert.notInclude(plain.sql, "ESCAPE");
        assert.strictEqual(plain.param, "%report%");
        const details = yield* plan(
          store,
          `SELECT draft_id FROM asset_name_trigram WHERE ${plain.sql}`,
          [plain.param],
        );
        assert.isTrue(
          details.some((detail) => /asset_name_trigram VIRTUAL TABLE INDEX 0:L/u.test(detail)),
          details.join("\n"),
        );
        const wild = nameLike("100%_a\\b");
        assert.include(wild.sql, "ESCAPE");
        assert.strictEqual(wild.param, "%100\\%\\_a\\\\b%");
      }),
    ),
  );

  it.effect("finds viewer neighbours in the asset index, newer and older", () =>
    withStore((store) =>
      Effect.gen(function* () {
        for (const [compare, order] of [
          [">", "ASC"],
          ["<", "DESC"],
        ] as const) {
          const details = yield* plan(store, neighbourSql(compare, order), [
            "local",
            "2026-01-01",
            "x",
          ]);
          assert.isTrue(
            details.some((detail) => /SEARCH drafts USING INDEX drafts_acct_asset/u.test(detail)),
            details.join("\n"),
          );
          assert.isFalse(
            details.some((detail) => /SCAN|TEMP B-TREE/u.test(detail)),
            details.join("\n"),
          );
        }
      }),
    ),
  );

  it.effect("answers readiness from partial indexes, and still sees a missing page object", () =>
    withStore((store) =>
      Effect.gen(function* () {
        yield* publish(store, "Plan", "<p>plan</p>");
        const unrecorded = yield* plan(
          store,
          "SELECT 1 FROM drafts INDEXED BY drafts_doc_unrecorded WHERE COALESCE(kind, 'doc') = 'doc'" +
            " AND (json_extract(doc, '$.currentObject') IS NULL" +
            " OR json_extract(doc, '$.currentObject') = '') LIMIT 1",
          [],
        );
        assert.isTrue(unrecorded.some((detail) => detail.includes("drafts_doc_unrecorded")));
        yield* store.checkReady;
      }),
    ),
  );
});

describe("hero index", () => {
  const cardImage = (state: Record<string, unknown>): Record<string, unknown> | null => {
    const drafts = state["drafts"] as ReadonlyArray<Record<string, unknown>>;
    return (drafts[0]?.["cardImage"] ?? null) as Record<string, unknown> | null;
  };
  /** Put every row back to "never indexed", as a database from before the index looks. */
  const unstamp = (dir: string) => {
    const db = new DatabaseSync(join(dir, "data", "pressbed.db"));
    db.exec("UPDATE drafts SET hero_index_version = 0, hero_content_hash = NULL");
    db.close();
  };

  it.effect("indexes a document hero at ingest, and again only when forced", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const auth = new AuthConfig();
        yield* publish(
          store,
          "Hero",
          '<meta property="og:image" content="https://cdn.example.org/hero.png"><p>hello</p>',
        );
        const image = cardImage(yield* store.queryDashboard(auth, "local", BASE, {}));
        assert.strictEqual(image?.["url"], "https://cdn.example.org/hero.png");
        // Ingest already stamped the row, so a run finds nothing stale.
        const again = yield* store.reindexHeroes();
        assert.strictEqual(again.scanned, 0);
        assert.strictEqual(again.updated, 0);
        const forced = yield* store.reindexHeroes({ force: true });
        assert.strictEqual(forced.scanned, 1);
      }),
    ),
  );

  it.effect("keeps revocation_epoch still through hero, version count and favorite writes", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const created = yield* publish(
          store,
          "Epoch",
          '<meta property="og:image" content="https://cdn.example.org/e.png"><p>one</p>',
        );
        const id = text(created["draftId"]);
        const epoch = (): number => {
          const db = new DatabaseSync(join(dir, "data", "pressbed.db"), { readOnly: true });
          const row = db
            .prepare("SELECT revocation_epoch AS e FROM drafts WHERE draft_id = ?")
            .get(id);
          db.close();
          return Number(row?.["e"]);
        };
        const before = epoch();
        unstamp(dir);
        yield* store.reindexHeroes();
        yield* store.reindexHeroes({ force: true });
        yield* store.setFavorite("local", id, true);
        yield* store.upsert({
          html: page("Epoch", "<p>two</p>"),
          filename: "epoch.html",
          baseUrl: BASE,
          draftId: id,
        });
        const db = new DatabaseSync(join(dir, "data", "pressbed.db"), { readOnly: true });
        const row = db.prepare("SELECT version_count AS n FROM drafts WHERE draft_id = ?").get(id);
        db.close();
        assert.strictEqual(Number(row?.["n"]), 2);
        assert.strictEqual(epoch(), before);
      }),
    ),
  );

  it.effect("indexes a row from before the index once, and not again", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const auth = new AuthConfig();
        yield* publish(
          store,
          "Old",
          '<meta property="og:image" content="https://cdn.example.org/old.png"><p>old</p>',
        );
        unstamp(dir);
        const run = yield* store.reindexHeroes();
        assert.strictEqual(run.scanned, 1);
        assert.strictEqual(run.remaining, 0);
        const image = cardImage(yield* store.queryDashboard(auth, "local", BASE, {}));
        assert.strictEqual(image?.["url"], "https://cdn.example.org/old.png");
        assert.strictEqual((yield* store.reindexHeroes()).scanned, 0);
      }),
    ),
  );

  it.effect("stamps a draft with no hero so it is not scanned again", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        yield* publish(store, "Plain", "<p>no image here</p>");
        assert.strictEqual((yield* store.reindexHeroes()).scanned, 0);
        unstamp(dir);
        const run = yield* store.reindexHeroes();
        assert.strictEqual(run.scanned, 1);
        assert.strictEqual(run.remaining, 0);
        assert.strictEqual((yield* store.reindexHeroes()).scanned, 0);
      }),
    ),
  );

  it.effect("takes the hero of a new version at ingest", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const auth = new AuthConfig();
        const first = yield* publish(store, "Moves", "<p>none</p>");
        assert.isNull(cardImage(yield* store.queryDashboard(auth, "local", BASE, {})));
        yield* publish(
          store,
          "Moves",
          '<meta property="og:image" content="https://cdn.example.org/two.png"><p>two</p>',
          { draftId: first["draftId"] },
        );
        const image = cardImage(yield* store.queryDashboard(auth, "local", BASE, {}));
        assert.strictEqual(image?.["url"], "https://cdn.example.org/two.png");
        assert.strictEqual((yield* store.reindexHeroes()).scanned, 0);
      }),
    ),
  );

  it.effect("limits a run and reports what is left", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        yield* publishMany(store, 3);
        unstamp(dir);
        const run = yield* store.reindexHeroes({ limit: 2 });
        assert.strictEqual(run.scanned, 2);
        assert.strictEqual(run.remaining, 1);
        const rest = yield* store.reindexHeroes();
        assert.strictEqual(rest.scanned, 1);
        assert.strictEqual(rest.remaining, 0);
      }),
    ),
  );
});

describe("readiness and text order", () => {
  it.effect("fails readiness when a doc row has no page object or the newest object is gone", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Ready", "<p>ready</p>");
        const id = text(created["draftId"]);
        yield* store.checkReady;
        const file = join(dir, "data", "drafts", id, "v1.html");
        const kept = readFileSync(file);
        rmSync(file);
        assert.isTrue(Predicate.isTagged(yield* Effect.flip(store.checkReady), "StorageError"));
        writeFileSync(file, kept);
        yield* store.checkReady;
        const db = new DatabaseSync(join(dir, "data", "pressbed.db"));
        db.exec(
          `UPDATE drafts SET doc = json_remove(doc, '$.currentObject') WHERE draft_id = '${id}'`,
        );
        db.close();
        assert.isTrue(Predicate.isTagged(yield* Effect.flip(store.checkReady), "StorageError"));
      }),
    ),
  );

  it.effect("orders text by code point, with astral characters after the basic plane", () =>
    Effect.sync(() => {
      assert.isBelow(compareText("a", "b"), 0);
      assert.isAbove(compareText("b", "a"), 0);
      assert.strictEqual(compareText("same", "same"), 0);
      assert.isBelow(compareText("ab", "abc"), 0);
      // U+FF5E is one UTF-16 unit above the surrogate range; U+1F600 is a pair, but a larger point.
      assert.isBelow(compareText("～", "\u{1f600}"), 0);
      assert.isAbove(compareText("\u{1f600}", "～"), 0);
      assert.isBelow(compareText("\u{1f600}", "\u{1f601}"), 0);
      assert.strictEqual(compareText("\u{1f600}", "\u{1f600}"), 0);
    }),
  );
});

describe("blob account leases", () => {
  const limits = {
    maxBlobBytes: 1024 * 1024,
    storageQuotaBytes: 0,
    blobGcGraceSeconds: LEASE_SECONDS,
    trashRetentionDays: 30,
  };
  const owner = "aa".repeat(16);
  const foreign = "bb".repeat(16);
  const stream = (bytes: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  const readRow = <T>(dir: string, sql: string, params: ReadonlyArray<string>): T | undefined => {
    const db = new DatabaseSync(join(dir, "data", "pressbed.db"), { readOnly: true });
    const row = db.prepare(sql).get(...params) as T | undefined;
    db.close();
    return row;
  };
  const accountLease = (dir: string, accountId: string, hash: string): string | undefined =>
    readRow<{ readonly value: string }>(dir, "SELECT value FROM meta_extra WHERE key = ?", [
      `blob-lease:${accountId}:${hash}`,
    ])?.value;
  const blobLease = (dir: string, hash: string): number | undefined => {
    const row = readRow<{ readonly leased_until: number | bigint }>(
      dir,
      "SELECT leased_until FROM content_blobs WHERE sha256 = ?",
      [hash],
    );
    return row === undefined ? undefined : Number(row.leased_until);
  };
  const leaseCount = (dir: string): number =>
    Number(
      readRow<{ readonly n: number | bigint }>(
        dir,
        "SELECT COUNT(*) AS n FROM meta_extra WHERE key GLOB 'blob-lease:*'",
        [],
      )?.n ?? 0,
    );

  it.effect(
    "renews an owner grant on present checks past the original expiry without granting others",
    () =>
      withStore((store, dir) =>
        Effect.gen(function* () {
          yield* store.ensureAccount(owner, "Owner");
          yield* store.ensureAccount(foreign, "Foreign");
          const t0 = toSeconds(FIXED_NOW);
          const bytes = new TextEncoder().encode("owner blob bytes");
          const hash = sha256Bytes(bytes);
          yield* store.putBlob(limits, hash, stream(bytes), "text/plain", owner);
          assert.strictEqual(accountLease(dir, owner, hash), String(t0 + LEASE_SECONDS));
          assert.strictEqual(blobLease(dir, hash), t0 + LEASE_SECONDS);

          const t1 = t0 + 1800;
          yield* TestClock.setTime(t1 * 1000);
          const wrongSize = yield* store.checkBlobs(
            [{ sha256: hash, sizeBytes: bytes.length + 1 }],
            owner,
          );
          assert.deepStrictEqual(wrongSize, { present: [], missing: [hash] });
          const absent = "0".repeat(64);
          const missing = yield* store.checkBlobs([{ sha256: absent, sizeBytes: 1 }], owner);
          assert.deepStrictEqual(missing, { present: [], missing: [absent] });
          const denied = yield* store.checkBlobs(
            [{ sha256: hash, sizeBytes: bytes.length }],
            foreign,
          );
          assert.deepStrictEqual(denied, { present: [], missing: [hash] });
          assert.strictEqual(accountLease(dir, owner, hash), String(t0 + LEASE_SECONDS));
          assert.strictEqual(accountLease(dir, owner, absent), undefined);
          assert.strictEqual(accountLease(dir, foreign, hash), undefined);
          assert.strictEqual(blobLease(dir, hash), t0 + LEASE_SECONDS);

          const renewed = yield* store.checkBlobs(
            [{ sha256: hash, sizeBytes: bytes.length }],
            owner,
          );
          assert.deepStrictEqual(renewed, { present: [hash], missing: [] });
          assert.strictEqual(accountLease(dir, owner, hash), String(t1 + LEASE_SECONDS));
          assert.strictEqual(blobLease(dir, hash), t1 + LEASE_SECONDS);

          // Earlier clock readings keep the longer expiry on both check and re-record.
          yield* TestClock.setTime((t0 + 900) * 1000);
          assert.deepStrictEqual(
            yield* store.checkBlobs([{ sha256: hash, sizeBytes: bytes.length }], owner),
            { present: [hash], missing: [] },
          );
          yield* store.putBlob(limits, hash, stream(bytes), "text/plain", owner);
          assert.strictEqual(accountLease(dir, owner, hash), String(t1 + LEASE_SECONDS));

          const pastOriginal = t0 + LEASE_SECONDS;
          yield* TestClock.setTime(pastOriginal * 1000);
          yield* store.sweepExpiredAndBlobs(limits, () => Effect.void);
          assert.deepStrictEqual(
            yield* store.checkBlobs([{ sha256: hash, sizeBytes: bytes.length }], foreign),
            { present: [], missing: [hash] },
          );
          assert.strictEqual(accountLease(dir, foreign, hash), undefined);
          const foreignCommit = yield* store.commitFile({
            isolated: true,
            accountId: foreign,
            sha256: hash,
            filename: "foreign.txt",
            baseUrl: BASE,
          });
          assert.strictEqual(foreignCommit.draft, undefined);
          assert.deepStrictEqual(foreignCommit.missing, [hash]);

          const ownerCommit = yield* store.commitFile({
            isolated: true,
            accountId: owner,
            sha256: hash,
            filename: "owner.txt",
            baseUrl: BASE,
          });
          assert.isDefined(ownerCommit.draft);
          assert.deepStrictEqual(ownerCommit.missing, []);

          // Missing object bytes on disk do not extend either lease.
          const goneBytes = new TextEncoder().encode("removed on disk");
          const goneHash = sha256Bytes(goneBytes);
          yield* store.putBlob(limits, goneHash, stream(goneBytes), "text/plain", owner);
          const goneExpiry = pastOriginal + LEASE_SECONDS;
          assert.strictEqual(accountLease(dir, owner, goneHash), String(goneExpiry));
          assert.strictEqual(blobLease(dir, goneHash), goneExpiry);
          rmSync(join(dir, "data", "blobs", "sha256", goneHash.slice(0, 2), goneHash));
          yield* TestClock.setTime((pastOriginal + 600) * 1000);
          assert.deepStrictEqual(
            yield* store.checkBlobs([{ sha256: goneHash, sizeBytes: goneBytes.length }], owner),
            { present: [], missing: [goneHash] },
          );
          assert.strictEqual(accountLease(dir, owner, goneHash), String(goneExpiry));
          assert.strictEqual(blobLease(dir, goneHash), goneExpiry);
        }),
      ),
  );

  it.effect("keeps non-personal blob checks working without per-account leases", () =>
    withStore((store, dir) =>
      Effect.gen(function* () {
        yield* store.ensureAccount(owner, "Owner");
        const t0 = toSeconds(FIXED_NOW);
        const bytes = new TextEncoder().encode("shared blob bytes");
        const hash = sha256Bytes(bytes);
        yield* store.putBlob(limits, hash, stream(bytes), "text/plain");
        assert.strictEqual(leaseCount(dir), 0);

        const t1 = t0 + 1800;
        yield* TestClock.setTime(t1 * 1000);
        assert.deepStrictEqual(
          yield* store.checkBlobs([{ sha256: hash, sizeBytes: bytes.length }]),
          { present: [hash], missing: [] },
        );
        assert.strictEqual(blobLease(dir, hash), t1 + LEASE_SECONDS);
        assert.strictEqual(leaseCount(dir), 0);

        yield* TestClock.setTime((t0 + LEASE_SECONDS) * 1000);
        const committed = yield* store.commitFile({
          accountId: owner,
          sha256: hash,
          filename: "shared.txt",
          baseUrl: BASE,
        });
        assert.isDefined(committed.draft);
        assert.deepStrictEqual(committed.missing, []);
      }),
    ),
  );
});
