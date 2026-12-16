/**
 * The state-changing gate over a real `main.ts` child process: a Bearer key writes without CSRF
 * headers, a browser session writes only with every browser header, and a passive Tailscale
 * identity never writes.
 */
/* oxlint-disable typescript/no-explicit-any -- JSON replies are read loosely in a black-box test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, csrfOf, firstCookie, send, Server, serverLayer, TOKEN } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

/** Sign in with the bootstrap token; the session cookie and its CSRF token. */
const signIn = (server: Running) =>
  Effect.gen(function* () {
    const html = { accept: "text/html", token: null } as const;
    const page = yield* send(server, "/dashboard", html);
    const form = /name="csrf" value="([^"]+)"/u.exec(page.text)?.[1] ?? "";
    const answer = yield* send(server, "/auth/sign-in", {
      ...html,
      method: "POST",
      body: new URLSearchParams({ csrf: form, next: "/dashboard", token: TOKEN }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: firstCookie(page),
      },
    });
    assert.strictEqual(answer.status, 303);
    const cookie = firstCookie(answer);
    const home = yield* send(server, "/dashboard", { ...html, headers: { Cookie: cookie } });
    const csrf = csrfOf(home.text);
    assert.notStrictEqual(csrf, "", "the dashboard carries the CSRF token");
    return { cookie, csrf };
  });

const create = (server: Running) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/a", { json: { title: "Gate" } });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["artifact"].id);
  });

const commentCount = (server: Running, id: string) =>
  api(server, `/api/a/${id}/comments`).pipe(
    Effect.map((res) => (res.body["comments"] as ReadonlyArray<unknown>).length),
  );

describe("requireMutation", () => {
  it.layer(serverLayer())("over HTTP", (it) => {
    const origin = (server: Running) => `http://127.0.0.1:${server.port}`;
    const browser = (server: Running, session: { cookie: string; csrf: string }) => ({
      Cookie: session.cookie,
      "X-CSRF-Token": session.csrf,
      "X-Pressbed": "1",
      "Sec-Fetch-Site": "same-origin",
      Origin: origin(server),
    });

    it.effect("lets a Bearer key write without browser headers", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const made = yield* api(server, `/api/a/${id}/comments`, { json: { text: "bearer" } });
        assert.strictEqual(made.status, 200, JSON.stringify(made.body));
        assert.strictEqual(yield* commentCount(server, id), 1);
        const wrong = yield* api(server, `/api/a/${id}/comments`, {
          token: "not-a-key",
          json: { text: "x" },
        });
        assert.strictEqual(wrong.status, 401);
      }),
    );

    it.effect("lets a session write with every browser header", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const session = yield* signIn(server);
        const made = yield* api(server, `/api/a/${id}/comments`, {
          token: null,
          json: { text: "browser" },
          headers: browser(server, session),
        });
        assert.strictEqual(made.status, 200, JSON.stringify(made.body));
        assert.strictEqual(yield* commentCount(server, id), 1);
      }),
    );

    it.effect("refuses a session write that lacks any one browser guard", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const session = yield* signIn(server);
        const good = browser(server, session);
        const without = (name: keyof typeof good) =>
          Object.fromEntries(Object.entries(good).filter(([key]) => key !== name));
        const cases: ReadonlyArray<readonly [string, Record<string, string>, number]> = [
          ["no X-Pressbed", without("X-Pressbed"), 403],
          ["wrong X-Pressbed", { ...good, "X-Pressbed": "0" }, 403],
          ["no Sec-Fetch-Site", without("Sec-Fetch-Site"), 403],
          ["cross-site", { ...good, "Sec-Fetch-Site": "cross-site" }, 403],
          ["same-site", { ...good, "Sec-Fetch-Site": "same-site" }, 403],
          ["no Origin", without("Origin"), 403],
          ["foreign Origin", { ...good, Origin: "https://evil.example.test" }, 403],
          ["no CSRF token", without("X-CSRF-Token"), 403],
          ["wrong CSRF token", { ...good, "X-CSRF-Token": "forged" }, 403],
        ];
        for (const [label, headers, status] of cases) {
          const out = yield* api(server, `/api/a/${id}/comments`, {
            token: null,
            json: { text: label },
            headers,
          });
          assert.strictEqual(out.status, status, `${label}: ${JSON.stringify(out.body)}`);
        }
        const form = yield* api(server, `/api/a/${id}/comments`, {
          token: null,
          body: "text=form",
          headers: { ...good, "Content-Type": "text/plain" },
        });
        assert.strictEqual(form.status, 415, "a text/plain form is not JSON");
        const urlencoded = yield* api(server, `/api/a/${id}/comments`, {
          token: null,
          body: "text=form",
          headers: { ...good, "Content-Type": "application/x-www-form-urlencoded" },
        });
        assert.strictEqual(urlencoded.status, 415);
        const cookieOnly = yield* api(server, `/api/a/${id}/comments`, {
          token: null,
          json: { text: "cookie" },
          headers: { Cookie: session.cookie },
        });
        assert.isTrue(cookieOnly.status === 401 || cookieOnly.status === 403);
        assert.strictEqual(yield* commentCount(server, id), 0, "nothing was written");
      }),
    );

    it.effect(
      "refuses a non-JSON type on an empty body and never reads a write from the query",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          const session = yield* signIn(server);
          const good = browser(server, session);
          const forged = yield* api(server, `/api/a/${id}/comments?text=injected`, {
            token: null,
            body: "",
            headers: { ...good, "Content-Type": "text/plain" },
          });
          assert.strictEqual(forged.status, 415, JSON.stringify(forged.body));
          const bare = yield* api(server, `/api/a/${id}/comments?text=injected`, {
            token: null,
            json: {},
            headers: good,
          });
          assert.strictEqual(bare.status, 400, "the query supplies no payload field");
          const keyed = yield* api(server, `/api/a/${id}/comments?text=injected`, { body: "" });
          assert.strictEqual(keyed.status, 400, "a key's write reads no query either");
          assert.strictEqual(yield* commentCount(server, id), 0, "nothing was written");
        }),
    );

    it.effect(
      "pins the Host of a session write with no base URL, and ignores X-Forwarded-Host",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          const session = yield* signIn(server);
          const good = browser(server, session);
          const spoofed = yield* api(server, `/api/a/${id}/comments`, {
            token: null,
            json: { text: "spoofed" },
            headers: { ...good, Host: "evil.example.test" },
          });
          assert.strictEqual(spoofed.status, 421, JSON.stringify(spoofed.body));
          const forwarded = yield* api(server, `/api/a/${id}/comments`, {
            token: null,
            json: { text: "forwarded" },
            headers: {
              ...good,
              Host: "evil.example.test",
              "X-Forwarded-Host": `127.0.0.1:${server.port}`,
            },
          });
          assert.strictEqual(forwarded.status, 421, "a direct caller cannot name its own host");
          assert.strictEqual(yield* commentCount(server, id), 0, "nothing was written");
        }),
    );

    it.effect("gates every write verb, and leaves a read alone", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const session = yield* signIn(server);
        const bare = { Cookie: session.cookie, "X-CSRF-Token": session.csrf };
        for (const [method, path] of [
          ["PATCH", `/api/a/${id}`],
          ["DELETE", `/api/a/${id}`],
          ["POST", `/api/a/${id}/v`],
        ] as const) {
          const out = yield* api(server, path, {
            method,
            token: null,
            ...(method === "DELETE" ? {} : { json: { title: "x", base: 0, files: {} } }),
            headers: bare,
          });
          assert.strictEqual(out.status, 403, `${method} ${path}`);
        }
        const read = yield* api(server, `/api/a/${id}`, { token: null, headers: bare });
        assert.strictEqual(read.status, 200);
        const kept = yield* api(server, `/api/a/${id}`);
        assert.strictEqual(kept.status, 200);
        assert.strictEqual(kept.body["artifact"].title, "Gate");
      }),
    );

    it.effect("never lets a passive Tailscale identity write", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const out = yield* api(server, `/api/a/${id}/comments`, {
          token: null,
          json: { text: "passive" },
          headers: {
            "Tailscale-User-Login": "reader@example.test",
            "X-Pressbed": "1",
            "Sec-Fetch-Site": "same-origin",
            Origin: origin(server),
          },
        });
        assert.isTrue(out.status === 401 || out.status === 403, String(out.status));
        assert.strictEqual(yield* commentCount(server, id), 0);
      }),
    );
  });

  it.layer(
    serverLayer({
      args: ["--trust-tailscale-identity", "--tailscale-viewer"],
    }),
  )("with a trusted Tailscale header", (it) => {
    it.effect("still refuses the passive identity on a write", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const out = yield* api(server, `/api/a/${id}/comments`, {
          token: null,
          json: { text: "passive" },
          headers: {
            "Tailscale-User-Login": "reader@example.test",
            "X-Pressbed": "1",
            "Sec-Fetch-Site": "same-origin",
            Origin: `http://127.0.0.1:${server.port}`,
          },
        });
        assert.isTrue(out.status === 401 || out.status === 403, String(out.status));
        assert.strictEqual(yield* commentCount(server, id), 0);
      }),
    );
  });

  it.layer(serverLayer({ args: ["--base-url", "https://pressbed.example.test"] }))(
    "with a configured base URL",
    (it) => {
      it.effect("answers 421 to a session write that names another host", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          const session = yield* signIn(server);
          const out = yield* api(server, `/api/a/${id}/comments`, {
            token: null,
            json: { text: "wrong host" },
            headers: {
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrf,
              "X-Pressbed": "1",
              "Sec-Fetch-Site": "same-origin",
              Origin: "https://pressbed.example.test",
              Host: "evil.example.test",
            },
          });
          assert.strictEqual(out.status, 421, JSON.stringify(out.body));
          assert.strictEqual(yield* commentCount(server, id), 0);
        }),
      );
    },
  );
});
