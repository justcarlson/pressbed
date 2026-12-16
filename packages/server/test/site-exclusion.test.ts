/**
 * An artifact is served only through a frame lease. Every other way to its bytes answers 404: a
 * site link, a bare ref, the raw route, the ZIP archive, a plain API read. A plain site stays as it
 * was, and `/s/` also refuses a trashed draft and a link that predates a revoking edit.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const BODY = "<!doctype html><title>t</title><p>secret artifact body</p>";

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];

const PASSIVE_ARGS = [...SITE_ARGS, "--trust-tailscale-identity", "--tailscale-viewer"];

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

const sql = (server: Running, text: string, params: ReadonlyArray<string | number>) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(server.dir, "data", "pressbed.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(text).run(...params);
    db.close();
  });

/** Commit a one-file site; with `type` set it is an artifact. Returns the draft id and the reply. */
const commit = (
  server: Running,
  type: string | undefined,
  extra: Readonly<Record<string, unknown>> = {},
) =>
  Effect.gen(function* () {
    const data = bytesOf(BODY);
    const stored = yield* api(server, `/api/blobs/${sha256(data)}`, {
      method: "PUT",
      bytes: data,
      headers: { "Content-Type": "application/octet-stream" },
    });
    assert.strictEqual(stored.status, 200);
    const made = yield* api(server, "/api/sites", {
      json: {
        files: [{ path: "index.html", sha256: sha256(data) }],
        title: "Exclusion demo",
        visibility: "link",
        ...extra,
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    if (type !== undefined) {
      yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", [type, id]);
    }
    return { id, made };
  });

const siteGet = (server: Running, path: string, headers: Record<string, string> = {}) =>
  send(server, path, { site: true, token: null, accept: "*/*", headers });

const signIn = (server: Running) =>
  Effect.gen(function* () {
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const res = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: form({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: "contract-token-0123456789",
      }),
      headers: { ...FORM, Cookie: firstCookie(page) },
    });
    assert.strictEqual(res.status, 303);
    const pair = (res.headers["set-cookie"] ?? "")
      .split(/, (?=[A-Za-z_-]+=)/u)
      .map((line) => line.split(";")[0] ?? "")
      .find((item) => item.startsWith("pressbed_session=") && item.length > 17);
    assert.isDefined(pair);
    return String(pair);
  });

describe("artifact exclusion", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("on the control and site listeners", (it) => {
    it.effect("refuses an artifact on every plain route and keeps a plain site open", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const art = yield* commit(server, "page");
        const plain = yield* commit(server, undefined);

        // The twin proves the routes work: a plain site serves on each of them.
        const plainUrl = String(plain.made.body["siteUrl"]);
        const plainPrefix = new URL(plainUrl).pathname.replace(/\/$/u, "");
        assert.include((yield* siteGet(server, `${plainPrefix}/`)).text, "secret artifact body");
        const hop = yield* siteGet(server, `/s/${plain.id}/`);
        assert.strictEqual(hop.status, 302);
        assert.strictEqual(
          (yield* send(server, `/f/${plain.id}/archive`, { accept: "*/*" })).status,
          200,
        );

        // `/s/<token>/`: the link the commit minted for the draft.
        const artPrefix = new URL(String(art.made.body["siteUrl"])).pathname.replace(/\/$/u, "");
        for (const path of [`${artPrefix}/`, `${artPrefix}/index.html`, `${artPrefix}/missing`]) {
          const res = yield* siteGet(server, path);
          assert.strictEqual(res.status, 404, path);
          assert.notInclude(res.text, "secret artifact body", path);
        }
        // `/s/<ref>/`: a bare ref never mints a link for an artifact.
        const bare = yield* siteGet(server, `/s/${art.id}/`);
        assert.notStrictEqual(bare.status, 302);
        assert.isUndefined(bare.headers["location"]);
        assert.notInclude(bare.text, "secret artifact body");
        const bareFile = yield* siteGet(server, `/s/${art.id}/index.html`);
        assert.notStrictEqual(bareFile.status, 200);
        assert.isUndefined(bareFile.headers["location"]);

        // `/f/<ref>/raw`, `/f/<ref>/archive` and a non-browser `/f/<ref>`.
        for (const path of [`/f/${art.id}/raw`, `/f/${art.id}/archive`, `/f/${art.id}`]) {
          for (const method of ["GET", "HEAD"]) {
            const res = yield* send(server, path, { accept: "*/*", method });
            assert.strictEqual(res.status, 404, `${method} ${path}`);
            assert.notInclude(res.text, "secret artifact body", path);
          }
        }
        const asHtml = yield* send(server, `/f/${art.id}`, {
          accept: "text/html",
          headers: { "User-Agent": "curl/8" },
        });
        assert.strictEqual(asHtml.status, 404, "a script client never gets the shell");
        const ranged = yield* send(server, `/f/${art.id}`, {
          accept: "text/html",
          headers: { Range: "bytes=0-5" },
        });
        assert.strictEqual(ranged.status, 404);
      }),
    );

    it.effect("never serves an artifact bytes through a link the site-url route mints", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const art = yield* commit(server, "page");
        const link = yield* api(server, `/api/drafts/${art.id}/site-url`);
        const url = typeof link.body["siteUrl"] === "string" ? link.body["siteUrl"] : undefined;
        if (url === undefined) {
          assert.notStrictEqual(link.status, 200, JSON.stringify(link.body));
          return;
        }
        const prefix = new URL(url).pathname.replace(/\/$/u, "");
        const res = yield* siteGet(server, `${prefix}/`);
        assert.strictEqual(res.status, 404);
        assert.notInclude(res.text, "secret artifact body");
      }),
    );

    it.effect("turns a plain site into an artifact: the old link stops at once", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commit(server, undefined);
        const prefix = new URL(String(made.made.body["siteUrl"])).pathname.replace(/\/$/u, "");
        assert.strictEqual((yield* siteGet(server, `${prefix}/`)).status, 200);
        yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", [
          "page",
          made.id,
        ]);
        assert.strictEqual((yield* siteGet(server, `${prefix}/`)).status, 404);
        yield* sql(server, "UPDATE drafts SET artifact_type = NULL WHERE draft_id = ?", [made.id]);
        assert.strictEqual((yield* siteGet(server, `${prefix}/`)).status, 200);
      }),
    );

    it.effect("refuses a trashed draft and a link minted before a revoking edit", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commit(server, undefined);
        // A bare ref mints a link that names the draft's revocation epoch.
        const hop = yield* siteGet(server, `/s/${made.id}/`);
        assert.strictEqual(hop.status, 302);
        const bound = hop.headers["location"] ?? "";
        assert.match(bound, /^\/s\/[^/]+\.[^/]+\/$/u);
        const payload = Buffer.from(bound.split("/")[2]?.split(".")[0] ?? "", "base64url").toString(
          "utf8",
        );
        assert.match(payload, /"rev":\d+/u, "the minted link carries the epoch");
        assert.strictEqual((yield* siteGet(server, bound)).status, 200);

        yield* sql(
          server,
          "UPDATE drafts SET revocation_epoch = revocation_epoch + 1 WHERE draft_id = ?",
          [made.id],
        );
        const stale = yield* siteGet(server, bound);
        assert.strictEqual(stale.status, 404);
        assert.notInclude(stale.text, "secret artifact body");
        // A fresh bare ref mints a link for the new epoch, and that one serves.
        const again = yield* siteGet(server, `/s/${made.id}/`);
        assert.strictEqual(again.status, 302);
        assert.strictEqual((yield* siteGet(server, again.headers["location"] ?? "")).status, 200);

        const trashed = yield* api(server, `/api/drafts/${made.id}/trash`, { json: {} });
        assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
        assert.strictEqual((yield* siteGet(server, again.headers["location"] ?? "")).status, 404);
        assert.notStrictEqual((yield* siteGet(server, `/s/${made.id}/`)).status, 302);
      }),
    );

    it.effect("serves the Shell to a signed-in browser, not the files", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const art = yield* commit(server, "page");
        const cookie = yield* signIn(server);
        const res = yield* send(server, `/f/${art.id}`, {
          accept: "text/html",
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(res.status, 200);
        assert.include(res.text, "<iframe");
        assert.notInclude(res.text, "secret artifact body");
        const csp = res.headers["content-security-policy"] ?? "";
        assert.include(csp, `frame-src http://127.0.0.1:${server.sitePort}`);
        assert.strictEqual(res.headers["x-frame-options"], "DENY");
        assert.include(res.headers["cache-control"] ?? "", "no-store");
      }),
    );
  });

  it.layer(serverLayer({ args: PASSIVE_ARGS }))("for a passive Tailscale reader", (it) => {
    const READER = { "Tailscale-User-Login": "reader@example.test" };

    it.effect("serves the Shell to a role-1 reader and nothing to a stranger", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const art = yield* commit(server, "page", { visibility: "private" });
        const granted = yield* api(server, `/api/drafts/${art.id}/sharing/grants`, {
          json: { type: "email", value: "reader@example.test", role: "viewer" },
        });
        assert.strictEqual(granted.status, 200, JSON.stringify(granted.body));

        const shell = yield* send(server, `/f/${art.id}`, {
          accept: "text/html",
          token: null,
          proxy: true,
          headers: READER,
        });
        assert.strictEqual(shell.status, 200, shell.text.slice(0, 300));
        assert.match(shell.text, /<iframe[^>]*\ssrc="[^"]*\/c\/[^"/]+\//u);
        assert.notInclude(shell.text, "secret artifact body");

        const stranger = yield* send(server, `/f/${art.id}`, {
          accept: "text/html",
          token: null,
          proxy: true,
          headers: { "Tailscale-User-Login": "stranger@example.test" },
        });
        assert.notInclude([200], stranger.status);
        assert.notInclude(stranger.text, "<iframe");

        // The reader has no way around the frame: raw and archive stay shut.
        for (const path of [`/f/${art.id}/raw`, `/f/${art.id}/archive`]) {
          const res = yield* send(server, path, {
            accept: "*/*",
            token: null,
            proxy: true,
            headers: READER,
          });
          assert.strictEqual(res.status, 404, path);
        }
      }),
    );

    it.effect("keeps the ordinary page for a plain site", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const plain = yield* commit(server, undefined, { visibility: "private" });
        yield* api(server, `/api/drafts/${plain.id}/sharing/grants`, {
          json: { type: "email", value: "reader@example.test", role: "viewer" },
        });
        const page = yield* send(server, `/f/${plain.id}`, {
          accept: "text/html",
          token: null,
          proxy: true,
          headers: READER,
        });
        assert.notStrictEqual(page.status, 404);
        assert.notInclude(page.text, 'id="pb-frame"');
        assert.notInclude(page.headers["location"] ?? "", "/c/");
      }),
    );
  });
});
