/** Dashboard search must see the same effective workspace and visibility as access checks. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { AuthConfig, RBACPolicy } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import { BASE, page, storeLayer, tempDir } from "./support/harness.ts";

const DESK = "cd".repeat(16);
const binding = (subject: string, workspace: string, account_id: string) => ({
  issuer: "https://id.example.com",
  subject,
  workspace,
  account_id,
});
// The legacy workspace is bound, so it is private.
const AUTH = new AuthConfig({
  policy: new RBACPolicy({
    personal_workspaces: {
      bindings: [binding("creator", "owner", "local"), binding("desk", "desk", DESK)],
    },
  }),
});

describe("search in personal policies", () => {
  it.effect("filters by effective workspace and visibility", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* Effect.gen(function* () {
        const store = yield* Store;
        const seed = (title: string, accountId: string, extra: Record<string, unknown>) =>
          store.upsert({ html: page(title, title), baseUrl: BASE, accountId, ...extra });
        yield* seed("team", "local", { workspace: "team", visibility: "workspace" });
        yield* seed("unset", "local", {});
        yield* seed("bound", "local", {
          workspace: "owner",
          visibility: "link",
          grants: [{ type: "email", value: "a@example.com", role: "viewer" }],
        });
        yield* seed("auto", "local", { workspace: "personal-x", visibility: "workspace" });
        yield* seed("desk", DESK, { visibility: "workspace" });
        const find = (accountId: string, q: string) =>
          Effect.map(store.queryDashboard(AUTH, accountId, BASE, { view: "all", q }), (result) =>
            (result["drafts"] as ReadonlyArray<Record<string, unknown>>)
              .map((draft) => String(draft["title"]))
              .sort(),
          );
        const mine = ["auto", "bound", "unset"];
        assert.deepStrictEqual(yield* find("local", "vis:workspace"), ["team"]);
        assert.deepStrictEqual(yield* find("local", "vis:private"), mine);
        assert.deepStrictEqual(yield* find("local", "vis:link"), []);
        assert.deepStrictEqual(yield* find("local", "is:shared"), ["team"]);
        assert.deepStrictEqual(yield* find("local", "ws:owner"), ["bound", "unset"]);
        assert.deepStrictEqual(yield* find("local", "ws:team"), ["team"]);
        assert.deepStrictEqual(yield* find(DESK, "ws:desk"), ["desk"]);
        assert.deepStrictEqual(yield* find(DESK, "ws:owner"), []);
        assert.deepStrictEqual(yield* find(DESK, "vis:private"), ["desk"]);
      }).pipe(Effect.provide(storeLayer(dir)));
    }),
  );
});
