/**
 * Search finds an artifact: `GET /api/drafts?q=` by its title, a file name and a shared document
 * word, and `GET /api/a?q=` by its record. A private document (`users/*`) never matches; the host
 * test covers `_*`, which the HTTP route refuses to write.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const create = (server: Running, body: Record<string, unknown>) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/a", { json: body });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["artifact"].id);
  });

const putDoc = (server: Running, id: string, path: string, json: Record<string, unknown>) =>
  Effect.gen(function* () {
    const put = yield* api(server, `/api/a/${id}/d/${path}`, { method: "PUT", json });
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  });

const draftIds = (server: Running, query: string) =>
  Effect.map(api(server, `/api/drafts?view=active&q=${encodeURIComponent(query)}`), (res) => {
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body["drafts"] as ReadonlyArray<{ readonly draftId: string }>).map(
      (draft) => draft.draftId,
    );
  });

const listIds = (server: Running, query: string) =>
  Effect.map(api(server, `/api/a?q=${encodeURIComponent(query)}`), (res) => {
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body["artifacts"] as ReadonlyArray<{ readonly id: string }>).map((a) => a.id);
  });

describe("artifact search", () => {
  it.layer(serverLayer())("over HTTP", (it) => {
    it.effect("finds an artifact in the dashboard by title, file name and shared document", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, { title: "Zephyrtitle plan" });
        const other = yield* create(server, { title: "Unrelated board" });
        assert.deepStrictEqual(yield* draftIds(server, "zephyrtitle"), [id]);

        const commit = yield* api(server, `/api/a/${id}/v`, {
          json: {
            base: 0,
            files: { "index.html": "<h1>x</h1>", "pages/narwhalpath.html": "<p>y</p>" },
          },
        });
        assert.strictEqual(commit.status, 200, JSON.stringify(commit.body));
        assert.deepStrictEqual(yield* draftIds(server, "narwhalpath"), [id]);

        yield* putDoc(server, id, "notes/shared", { text: "quokkaword is public" });
        assert.deepStrictEqual(yield* draftIds(server, "quokkaword"), [id]);
        assert.notInclude(yield* draftIds(server, "quokkaword"), other);

        // A rename moves the index with it.
        const renamed = yield* api(server, `/api/a/${id}`, {
          method: "PATCH",
          json: { title: "Axolotltitle plan" },
        });
        assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
        assert.deepStrictEqual(yield* draftIds(server, "axolotltitle"), [id]);
        assert.deepStrictEqual(yield* draftIds(server, "zephyrtitle"), []);
      }),
    );

    it.effect("never matches a private document", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, { title: "Private docs check" });
        yield* putDoc(server, id, "users/local/mine", { text: "wombatuser secret" });
        yield* putDoc(server, id, "notes/open", { text: "wombatshared is public" });
        assert.deepStrictEqual(yield* draftIds(server, "wombatuser"), []);
        assert.deepStrictEqual(yield* draftIds(server, "wombatshared"), [id]);
      }),
    );

    it.effect("filters GET /api/a by title, folder, type and slug", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, { title: "Lemurtitle board", folder: "Okapi-folder" });
        const other = yield* create(server, { title: "Plain notes" });
        assert.deepStrictEqual(yield* listIds(server, "lemurtitle"), [id]);
        assert.deepStrictEqual(yield* listIds(server, "OKAPI-FOLDER"), [id]);
        assert.deepStrictEqual(yield* listIds(server, "no-such-artifact-text"), []);
        const all = yield* listIds(server, "");
        assert.includeMembers(all, [id, other]);
        // A document word is not a record field: the list never reads a body.
        yield* putDoc(server, id, "users/local/plan", { text: "gnuprivate" });
        assert.deepStrictEqual(yield* listIds(server, "gnuprivate"), []);
      }),
    );
  });
});
