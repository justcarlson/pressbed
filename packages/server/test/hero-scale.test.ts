/**
 * Card images and paging over a real `main.ts` child process: the hero of a document, a Markdown
 * file and a site, the idempotent re-index, the pages of the dashboard, the API and `/mcp`, and the
 * 304 of an asset.
 */
/* oxlint-disable typescript/no-explicit-any -- JSON replies are read loosely in a black-box test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, firstCookie, send, Server, serverLayer, TOKEN } from "./support/blackbox.ts";
import type { ApiRes, Running } from "./support/blackbox.ts";

const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const HERO = "https://cdn.example.org/hero.png";

const doc = (title: string, head = ""): string =>
  `<!doctype html><title>${title}</title>${VIEWPORT}${head}<p>${title}</p>`;

const upload = (server: Running, payload: Readonly<Record<string, unknown>>) =>
  api(server, "/api/uploads", { json: payload });

const made = (res: ApiRes): Record<string, any> => {
  assert.isTrue([200, 201].includes(res.status), `${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
};

/** Sign in to the dashboard with the bootstrap token and return the session cookie. */
const signIn = (server: Running) =>
  Effect.gen(function* () {
    const html = { accept: "text/html", token: null } as const;
    const page = yield* send(server, "/dashboard", html);
    const csrf = /name="csrf" value="([^"]+)"/u.exec(page.text)?.[1] ?? "";
    const answer = yield* send(server, "/auth/sign-in", {
      ...html,
      method: "POST",
      body: new URLSearchParams({ csrf, next: "/dashboard", token: TOKEN }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: firstCookie(page),
      },
    });
    assert.strictEqual(answer.status, 303);
    return firstCookie(answer);
  });

/** `GET /dashboard` as JSON, with the session of a signed-in browser. */
const listing = (server: Running, cookie: string, query = "") =>
  api(server, `/dashboard?format=json${query === "" ? "" : `&${query}`}`, {
    token: null,
    headers: { Cookie: cookie },
  });

const heroOf = (reply: ApiRes, draftId: string): Record<string, any> | null => {
  const found = (reply.body["drafts"] as ReadonlyArray<any>).find(
    (draft) => draft.draftId === draftId,
  );
  assert.isDefined(found, `draft ${draftId} is listed`);
  return found.cardImage ?? null;
};

const rpc = (server: Running, name: string, args: unknown) =>
  api(server, "/mcp", {
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  }).pipe(
    Effect.map((res) => {
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body["result"].structuredContent as Record<string, any>;
    }),
  );

describe("hero images", () => {
  // One child server serves every test here: a spawn costs more than the tests themselves.
  it.layer(serverLayer())("end to end", (it) => {
    const COUNT = 5;

    it.effect("takes the card image of an HTML document", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const body = made(
          yield* upload(server, {
            html: doc("Hero page", `<meta property="og:image" content="${HERO}">`),
          }),
        );
        const image = heroOf(yield* listing(server, cookie), String(body["draftId"]));
        assert.strictEqual(image?.["url"], HERO);
        const plain = made(yield* upload(server, { html: doc("No image") }));
        assert.isNull(heroOf(yield* listing(server, cookie), String(plain["draftId"])));
      }),
    );

    it.effect("takes the first image of a Markdown document", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const body = made(
          yield* upload(server, {
            content: "# Notes\n\n![chart](https://cdn.example.org/chart.png)\n\nText.\n",
            filename: "notes.md",
            format: "markdown",
          }),
        );
        const image = heroOf(yield* listing(server, cookie), String(body["draftId"]));
        assert.strictEqual(image?.["url"], "https://cdn.example.org/chart.png");
      }),
    );

    it.effect("takes the card image of a site from its entry page", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const body = made(
          yield* upload(server, {
            slug: "hero-site",
            files: [
              {
                path: "index.html",
                html: doc("Site home", `<meta property="og:image" content="${HERO}">`),
              },
              { path: "about.html", html: doc("About") },
            ],
          }),
        );
        const image = heroOf(yield* listing(server, cookie), String(body["draftId"]));
        assert.strictEqual(image?.["url"], HERO);
      }),
    );

    it.effect("re-indexes once: a second run scans nothing", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const refused = yield* api(server, "/api/admin/reindex-heroes", {
          json: {},
          token: null,
        });
        assert.isTrue([401, 403].includes(refused.status), String(refused.status));
        const forced = yield* api(server, "/api/admin/reindex-heroes", {
          json: { force: true },
        });
        assert.strictEqual(forced.status, 200, JSON.stringify(forced.body));
        assert.strictEqual(forced.body["ok"], true);
        assert.isAtLeast(forced.body["scanned"], 1);
        assert.strictEqual(forced.body["remaining"], 0);
        const again = yield* api(server, "/api/admin/reindex-heroes", { json: {} });
        assert.strictEqual(again.status, 200, JSON.stringify(again.body));
        assert.strictEqual(again.body["scanned"], 0);
        assert.strictEqual(again.body["remaining"], 0);
        assert.strictEqual(again.body["heroIndexVersion"], forced.body["heroIndexVersion"]);
        const bad = yield* api(server, "/api/admin/reindex-heroes", { json: { limit: -1 } });
        assert.strictEqual(bad.status, 400, JSON.stringify(bad.body));
      }),
    );

    it.effect("pages the dashboard, the API list and the MCP tools", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        // The server is shared with the other tests: count what is there before the upload.
        const before = yield* listing(server, cookie);
        const base = Number(before.body["total"] ?? before.body["drafts"].length);
        const ids: Array<string> = [];
        for (let index = 0; index < COUNT; index += 1) {
          const body = made(yield* upload(server, { html: doc(`Zebrafold ${index}`) }));
          ids.push(String(body["draftId"]));
        }
        const total = base + COUNT;

        const first = yield* listing(server, cookie, "limit=2");
        assert.strictEqual(first.body["drafts"].length, 2);
        assert.strictEqual(first.body["total"], total);
        assert.strictEqual(first.body["offset"], 0);
        assert.strictEqual(first.body["limit"], 2);
        assert.isTrue(first.body["hasMore"]);

        const last = yield* listing(server, cookie, `limit=2&offset=${total - 1}`);
        assert.strictEqual(last.body["drafts"].length, 1);
        assert.strictEqual(last.body["offset"], total - 1);
        assert.isFalse(last.body["hasMore"]);

        // `page` is one-indexed and gives the same rows as the offset it stands for.
        const byPage = yield* listing(server, cookie, "limit=2&page=2");
        const byOffset = yield* listing(server, cookie, "limit=2&offset=2");
        assert.strictEqual(byPage.body["offset"], 2);
        assert.deepStrictEqual(
          (byPage.body["drafts"] as ReadonlyArray<any>).map((draft) => draft.draftId),
          (byOffset.body["drafts"] as ReadonlyArray<any>).map((draft) => draft.draftId),
        );

        // Pages never overlap and, taken together, hold every draft once.
        const seen: Array<string> = [];
        for (let offset = 0; offset < total; offset += 2) {
          const page = yield* listing(server, cookie, `limit=2&offset=${offset}`);
          for (const draft of page.body["drafts"] as ReadonlyArray<any>) {
            seen.push(String(draft.draftId));
          }
        }
        assert.strictEqual(seen.length, total);
        assert.strictEqual(new Set(seen).size, total);
        for (const id of ids) {
          assert.isTrue(seen.includes(id), `${id} is on a page`);
        }

        const all = yield* listing(server, cookie, `limit=${total}`);
        assert.isFalse(all.body["hasMore"]);
        assert.strictEqual(all.body["drafts"].length, total);

        const clamped = yield* listing(server, cookie, "limit=0&offset=-3");
        assert.strictEqual(clamped.status, 200);
        assert.isAtLeast(clamped.body["limit"], 1);
        assert.strictEqual(clamped.body["offset"], 0);

        const paged = yield* api(server, `/api/drafts?limit=3&offset=${total - 2}`);
        assert.strictEqual(paged.status, 200);
        assert.strictEqual(paged.body["drafts"].length, 2);
        assert.strictEqual(paged.body["total"], total);
        assert.isFalse(paged.body["hasMore"]);
        const bare = yield* api(server, "/api/drafts");
        assert.strictEqual(bare.body["drafts"].length, total);
        assert.strictEqual(bare.body["total"], total);
        assert.isFalse(bare.body["hasMore"]);

        const listed = yield* rpc(server, "pressbed_list", { limit: 2, offset: 1 });
        assert.strictEqual(listed["drafts"].length, 2);
        assert.strictEqual(listed["total"], total);
        assert.strictEqual(listed["offset"], 1);
        const found = yield* rpc(server, "pressbed_search", {
          query: "Zebrafold",
          limit: 1,
          offset: 4,
        });
        assert.strictEqual(found["drafts"].length, 1);
        assert.strictEqual(found["total"], COUNT);
        assert.strictEqual(found["offset"], 4);
      }),
    );

    it.effect("opens in the layout of the query, then the cookie, then the account", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const layoutOf = (query: string, extra = "") =>
          Effect.map(
            send(server, `/dashboard${query}`, {
              accept: "text/html",
              token: null,
              headers: { Cookie: `${cookie}${extra}` },
            }),
            (res) => /class="pb-list" data-layout="(grid|list)"/u.exec(res.text)?.[1],
          );
        assert.strictEqual(yield* layoutOf(""), "grid");
        assert.strictEqual(yield* layoutOf("", "; pb_layout=list"), "list");
        assert.strictEqual(yield* layoutOf("", "; pb_layout=bogus"), "grid");
        assert.strictEqual(yield* layoutOf("?layout=list", "; pb_layout=grid"), "list");
        assert.strictEqual(yield* layoutOf("?layout=grid", "; pb_layout=list"), "grid");
      }),
    );

    it.effect("answers 304 to a held asset and 200 to a stale tag", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const html = yield* send(server, "/dashboard", {
          accept: "text/html",
          token: null,
          headers: { Cookie: cookie },
        });
        const path = /\/assets\/[^"'\s)<>]+/u.exec(html.text)?.[0];
        assert.isDefined(path, "the dashboard links an asset");
        const fresh = yield* send(server, String(path), { token: null });
        assert.strictEqual(fresh.status, 200);
        const etag = fresh.headers["etag"];
        assert.isDefined(etag);
        const held = yield* send(server, String(path), {
          token: null,
          headers: { "If-None-Match": String(etag) },
        });
        assert.strictEqual(held.status, 304);
        assert.strictEqual(held.text, "");
        assert.strictEqual(held.headers["etag"], etag);
        const stale = yield* send(server, String(path), {
          token: null,
          headers: { "If-None-Match": '"not-this-one"' },
        });
        assert.strictEqual(stale.status, 200);
      }),
    );
  });
});
