/**
 * `GET /artifacts` over a real `main.ts` child process: the sign-in gate, the server-rendered
 * gallery for a session, the read-only view for a passive Tailscale reader, and the route edges.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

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

const TYPES = ["doc", "sheet", "design", "slides", "whiteboard", "page"] as const;

/** Sign in with the bootstrap token; the session cookie pair. */
const signIn = (server: Running) =>
  Effect.gen(function* () {
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const res = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: form({
        csrf: csrfOf(page.text),
        next: "/artifacts",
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

/** One artifact of each type. */
const seed = (server: Running) =>
  Effect.gen(function* () {
    for (const type of TYPES) {
      const made = yield* api(server, "/api/a", { json: { type, title: `Gallery ${type}` } });
      assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    }
  });

describe("artifact gallery over HTTP", () => {
  it.layer(serverLayer({ args: PASSIVE_ARGS }))("the page", (it) => {
    it.effect("asks an anonymous browser to sign in", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const res = yield* send(server, "/artifacts", { accept: "text/html", token: null });
        assert.strictEqual(res.status, 200);
        assert.include(res.text, 'name="csrf"');
        assert.notInclude(res.text, 'id="pb-app"');
      }),
    );

    it.effect(
      "draws the gallery for a session, with the nonced script and both theme colours",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          yield* seed(server);
          const cookie = yield* signIn(server);
          const res = yield* send(server, "/artifacts", {
            accept: "text/html",
            token: null,
            headers: { Cookie: cookie },
          });
          assert.strictEqual(res.status, 200, res.text.slice(0, 300));
          assert.include(res.text, 'id="pb-app"');
          assert.include(res.text, 'id="pb-state"');
          assert.include(res.text, "pb-g-");
          assert.include(res.text, "Gallery doc");
          assert.include(res.text, "Gallery whiteboard");
          assert.include(res.text, '"writable":true');
          assert.lengthOf(res.text.match(/<meta name="theme-color"/gu) ?? [], 2);
          const nonce = /<script nonce="([^"]+)"/u.exec(res.text)?.[1];
          assert.isDefined(nonce);
          assert.include(res.headers["content-security-policy"] ?? "", `'nonce-${nonce}'`);
          const trailing = yield* send(server, "/artifacts/", {
            accept: "text/html",
            token: null,
            headers: { Cookie: cookie },
          });
          assert.strictEqual(trailing.status, 200);
          assert.include(trailing.text, 'id="pb-app"');
        }),
    );

    it.effect("drops a resolved comment thread from Needs attention", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* api(server, "/api/a", {
          json: { type: "doc", title: "Gallery waiting" },
        });
        assert.strictEqual(made.status, 200, JSON.stringify(made.body));
        const artifact = made.body["artifact"];
        const id = String(
          typeof artifact === "object" && artifact !== null && "id" in artifact ? artifact.id : "",
        );
        assert.notStrictEqual(id, "");
        const thread = yield* api(server, `/api/a/${id}/comments`, {
          json: { text: "Please tighten the second section." },
        });
        assert.strictEqual(thread.status, 200, JSON.stringify(thread.body));
        const comment = thread.body["comment"];
        const commentId = String(
          typeof comment === "object" && comment !== null && "id" in comment ? comment.id : "",
        );
        assert.notStrictEqual(commentId, "");
        const asked = yield* api(server, `/api/a/${id}/comments/${commentId}/agent`, {
          json: { state: "requested" },
        });
        assert.strictEqual(asked.status, 200, JSON.stringify(asked.body));
        const cookie = yield* signIn(server);
        const page = () =>
          send(server, "/artifacts", {
            accept: "text/html",
            token: null,
            headers: { Cookie: cookie },
          });
        const waiting = yield* page();
        assert.include(waiting.text, '"attention":"requested"');
        const resolved = yield* api(server, `/api/a/${id}/comments/${commentId}/resolve`, {
          json: {},
        });
        assert.strictEqual(resolved.status, 200, JSON.stringify(resolved.body));
        const done = yield* page();
        assert.include(done.text, "Gallery waiting");
        assert.notInclude(done.text, '"attention":"requested"');
      }),
    );

    it.effect("answers 404 to other methods and never serves gallery.js as an asset", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const post = yield* send(server, "/artifacts", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: "",
          headers: { Cookie: cookie },
        });
        assert.strictEqual(post.status, 404);
        const asset = yield* send(server, "/_/gallery.js", { site: true, token: null });
        assert.strictEqual(asset.status, 404);
      }),
    );

    it.effect("gives a passive Tailscale reader a read-only gallery", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const res = yield* send(server, "/artifacts", {
          accept: "text/html",
          token: null,
          proxy: true,
          headers: { "Tailscale-User-Login": "reader@example.test" },
        });
        assert.strictEqual(res.status, 200, res.text.slice(0, 300));
        assert.include(res.text, 'id="pb-app"');
        assert.include(res.text, '"writable":false');
        assert.notInclude(res.text, 'aria-label="New artifact"');
      }),
    );
  });
});
