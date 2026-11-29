/**
 * Cross-engine proof: the Python `tailplan_server.Store` writes a data folder, the Effect `Store`
 * reads and changes it, and the Python `Store` opens it again and finds every row and file intact.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, page, python, storeLayer, tempDir } from "./support/harness.ts";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const record = (value: unknown): Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const array = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

describe("Python and Effect Store interop", () => {
  it.live("opens, queries and changes a Python folder, and Python reads the result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const data = join(dir, "data");
        const seed = python("seed", data);
        const alphaId = text(seed.draftId);
        const docsId = text(seed.docsId);
        const otherId = text(seed.otherId);
        const pyKey = text(record(seed.key).token);
        const pySession = text(seed.session);
        const device = record(seed.device);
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

          const polled = yield* store.pollDeviceLogin(text(device.deviceCode));
          assert.strictEqual(polled["status"], "pending");
          const login = yield* store.deviceLogin(text(device.userCode));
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

        // Python opens the folder again.
        const verified = python("verify", data, {
          draftIds: [alphaId, docsId, typescript.freshId],
          terms: ["okapi", "zebra", "walrus", "quokka"],
          tokens: { ts: typescript.tsKey, py: pyKey, bad: "pb_nope" },
          sessions: { ts: typescript.tsSession, py: pySession, bad: "x".repeat(40) },
        });
        assert.deepStrictEqual(verified.quickCheck, ["ok"]);
        assert.strictEqual(verified.userVersion, 4);
        const pages = record(verified.pages);
        assert.deepStrictEqual(record(pages[alphaId]), {
          "1": seed.alphaV1Sha,
          "2": seed.alphaV2Sha,
          "3": typescript.thirdSha,
        });
        assert.strictEqual(Object.keys(record(pages[typescript.freshId])).length, 1);
        const search = record(verified.search);
        assert.deepStrictEqual(search.okapi, [alphaId]);
        assert.deepStrictEqual(search.zebra, []);
        assert.deepStrictEqual(search.walrus, [docsId]);
        assert.deepStrictEqual(search.quokka, [typescript.freshId]);
        const grants = record(verified.grants);
        assert.deepStrictEqual(
          array(grants[alphaId])
            .map((row) => JSON.stringify(row))
            .sort(),
          [
            ["email", "bob@example.com", "viewer"],
            ["email", "dave@example.com", "editor"],
            ["tailscale_login", "carol@github", "editor"],
          ].map((row) => JSON.stringify(row)),
        );
        assert.deepStrictEqual(
          array(verified.audit).map((row) => array(row)[0]),
          ["draft.publish", "draft.update"],
        );
        assert.deepStrictEqual(verified.authenticated, { ts: true, py: true, bad: false });
        assert.deepStrictEqual(verified.sessions, { ts: true, py: true, bad: false });
        const titles = array(verified.drafts).map((row) => array(row)[1]);
        assert.sameMembers(titles, ["Alpha plan", "Docs home", "Turing note"]);

        // The HTML file bytes on disk are what was published.
        const v3 = readFileSync(join(data, "drafts", alphaId, "v3.html"), "utf8");
        assert.strictEqual(sha(v3), typescript.thirdSha);
      }),
    ),
  );
});
