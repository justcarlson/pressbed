/**
 * Cross-engine proof: the retired Python `tailplan_server.Store` wrote a data folder (kept as the
 * fixture `fixtures/seed`). The Effect `Store` reads and changes it, then a second Effect `Store`
 * opens it again and finds every row and file intact.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, copySeed, page, storeLayer, tempDir } from "./support/harness.ts";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const text = (value: unknown): string => (typeof value === "string" ? value : "");

describe("Python and Effect Store interop", () => {
  it.effect("opens, queries and changes a Python folder, and a new Store reads the result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const data = join(dir, "data");
        const seed = copySeed(data);
        // The key, the session and the device code in the seed are alive for the next hour.
        yield* TestClock.setTime(seed.seededAtMs + 60_000);
        const alphaId = seed.draftId;
        const docsId = seed.docsId;
        const otherId = seed.otherId;
        const pyKey = seed.key.token;
        const pySession = seed.session;
        const device = seed.device;
        const capture = auditCapture();

        const typescript = yield* Effect.gen(function* () {
          const store = yield* Store;

          // Read what Python wrote.
          const listed = yield* store.listDrafts("local", BASE, true);
          assert.deepStrictEqual(
            listed.map((draft) => text(draft["draftId"])).sort(),
            [alphaId, docsId].sort(),
          );
          const alpha = listed.find((draft) => draft["draftId"] === alphaId);
          assert.deepStrictEqual(alpha?.["tags"], ["plan", "q4"]);
          assert.isTrue(Predicate.isString(alpha?.["favoritedAt"]));

          const first = yield* store.getPage(alphaId, 1, "");
          const second = yield* store.getPage(alphaId, null, "");
          assert.strictEqual(sha(first?.doc ?? ""), seed.alphaV1Sha);
          assert.strictEqual(sha(second?.doc ?? ""), seed.alphaV2Sha);
          assert.strictEqual(second?.version, 2);
          const guide = yield* store.getPage(docsId, null, "guide.html");
          assert.include(guide?.doc ?? "", "guide walrus");
          const root = yield* store.getPage(docsId, null, "");
          assert.include(root?.doc ?? "", "Docs home");

          assert.deepStrictEqual([...(yield* store.searchFts("local", "zebra")).keys()], [alphaId]);
          assert.deepStrictEqual([...(yield* store.searchFts("local", "walrus")).keys()], [docsId]);
          assert.strictEqual((yield* store.searchFts("local", "wombat")).size, 0);

          const grants = yield* store.listGrants(alphaId);
          assert.deepStrictEqual(
            grants.map((grant) => [grant["type"], grant["value"], grant["role"]]).sort(),
            [
              ["email", "bob@example.com", "viewer"],
              ["tailscale_login", "carol@github", "editor"],
            ],
          );

          const authed = yield* store.authenticate(pyKey, "bootstrap-secret");
          assert.strictEqual(authed?.["accountId"], "local");
          assert.isUndefined(yield* store.authenticate("pb_wrong", "bootstrap-secret"));
          const session = yield* store.sessionRecord(pySession);
          assert.strictEqual(session?.["accountId"], "local");
          assert.strictEqual(session?.["authMethod"], "oidc");

          const polled = yield* store.pollDeviceLogin(device.deviceCode);
          assert.strictEqual(polled["status"], "pending");
          const login = yield* store.deviceLogin(device.userCode);
          assert.isDefined(login);

          const principal = yield* store.principal("https://idp.example.com", "sub-1");
          assert.strictEqual(principal?.["email"], "alice@example.com");

          const audit = yield* store.listAudit({ limit: 10 });
          assert.deepStrictEqual(
            audit.map((row) => [row["event"], row["targetId"]]),
            [["draft.publish", alphaId]],
          );
          const foreign = yield* store.listDrafts("acct-2", BASE, true);
          assert.deepStrictEqual(
            foreign.map((draft) => draft["draftId"]),
            [otherId],
          );

          // Change it.
          const thirdHtml = page("Alpha plan", "<p>third revision okapi</p>");
          const third = yield* store.upsert({
            html: thirdHtml,
            filename: "alpha.html",
            draftId: alphaId,
            baseUrl: BASE,
            requestKey: "ts-key-1",
            accountId: "local",
          });
          assert.strictEqual(third["versionNumber"], 3);
          const replay = yield* store.upsert({
            html: thirdHtml,
            filename: "alpha.html",
            draftId: alphaId,
            baseUrl: BASE,
            requestKey: "ts-key-1",
            accountId: "local",
          });
          assert.strictEqual(replay["versionNumber"], 3);
          const fresh = yield* store.upsert({
            html: page("Turing note", "<p>café 中文 quokka</p>"),
            filename: "turing.html",
            baseUrl: BASE,
            accountId: "local",
            tags: ["ts", "note"],
            slug: "turing-note",
          });
          const freshId = text(fresh["draftId"]);
          yield* store.addGrant(alphaId, "email", "dave@example.com", "editor", "local");
          yield* store.setFavorite("local", docsId, true);
          yield* store.setTags("local", docsId, ["docs"]);
          yield* store.changeDraft("local", docsId, "disable", "check");
          yield* store.changeDraft("local", docsId, "enable", null);
          yield* store.bulkUpdate("local", [alphaId, docsId], "add_tag", "bulk");
          const created = yield* store.createKey("local", "ts key", 3600);
          const tsKey = text(created["token"]);
          const tsSession = yield* store.createSession({
            accountId: "local",
            authMethod: "oidc",
            csrf: "csrf-ts",
            ttl: 3600,
          });
          yield* store.audit({
            event: "draft.update",
            actor: { accountId: "local", email: "alice@example.com" },
            targetType: "draft",
            targetId: alphaId,
            detail: { version: 3 },
          });
          return { freshId, tsKey, tsSession, thirdSha: sha(thirdHtml) };
        }).pipe(Effect.provide(storeLayer(data, capture)));

        // The redacted wide event reached the sink and has no email address.
        assert.strictEqual(capture.lines.length, 1);
        assert.notInclude(capture.lines[0]?.line ?? "", "alice@example.com");
        assert.include(capture.lines[0]?.line ?? "", "draft.update");

        // A new Store opens the folder again.
        const db = new DatabaseSync(join(data, "pressbed.db"), { readOnly: true });
        assert.deepStrictEqual(
          db
            .prepare("PRAGMA quick_check")
            .all()
            .map((row) => row["quick_check"]),
          ["ok"],
        );
        assert.strictEqual(db.prepare("PRAGMA user_version").get()?.["user_version"], 4);
        db.close();

        yield* Effect.gen(function* () {
          const store = yield* Store;
          const versions = (draftId: string, count: number) =>
            Effect.forEach(
              Array.from({ length: count }, (_, index) => index + 1),
              (number) =>
                store.getPage(draftId, number, "").pipe(Effect.map((got) => sha(got?.doc ?? ""))),
            );
          assert.deepStrictEqual(yield* versions(alphaId, 3), [
            seed.alphaV1Sha,
            seed.alphaV2Sha,
            typescript.thirdSha,
          ]);
          assert.strictEqual((yield* versions(typescript.freshId, 1)).length, 1);
          const search = (term: string) =>
            store.searchFts("local", term).pipe(Effect.map((hits) => [...hits.keys()]));
          assert.deepStrictEqual(yield* search("okapi"), [alphaId]);
          assert.deepStrictEqual(yield* search("zebra"), []);
          assert.deepStrictEqual(yield* search("walrus"), [docsId]);
          assert.deepStrictEqual(yield* search("quokka"), [typescript.freshId]);
          assert.deepStrictEqual(
            (yield* store.listGrants(alphaId))
              .map((grant) => JSON.stringify([grant["type"], grant["value"], grant["role"]]))
              .sort(),
            [
              ["email", "bob@example.com", "viewer"],
              ["email", "dave@example.com", "editor"],
              ["tailscale_login", "carol@github", "editor"],
            ].map((row) => JSON.stringify(row)),
          );
          assert.sameMembers(
            (yield* store.listAudit({ limit: 50 })).map((row) => text(row["event"])),
            ["draft.publish", "draft.update"],
          );
          assert.isDefined(yield* store.authenticate(typescript.tsKey, "bootstrap-secret"));
          assert.isDefined(yield* store.authenticate(pyKey, "bootstrap-secret"));
          assert.isUndefined(yield* store.authenticate("pb_nope", "bootstrap-secret"));
          assert.isDefined(yield* store.sessionRecord(typescript.tsSession));
          assert.isDefined(yield* store.sessionRecord(pySession));
          assert.isUndefined(yield* store.sessionRecord("x".repeat(40)));
          assert.sameMembers(
            (yield* store.listDrafts("local", BASE, true)).map((draft) => text(draft["title"])),
            ["Alpha plan", "Docs home", "Turing note"],
          );
        }).pipe(Effect.provide(storeLayer(data)));

        // The HTML file bytes on disk are what was published.
        const v3 = readFileSync(join(data, "drafts", alphaId, "v3.html"), "utf8");
        assert.strictEqual(sha(v3), typescript.thirdSha);
      }),
    ),
  );
});
