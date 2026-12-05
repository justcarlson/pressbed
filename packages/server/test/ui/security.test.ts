/**
 * Black-box checks on the real server: the secret pages stay script-free, the one-time key shows
 * once, forms carry their CSRF token, and untrusted draft text never becomes markup.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  api,
  csrfOf,
  firstCookie,
  send,
  Server,
  serverLayer,
  TOKEN,
  type Res,
  type Running,
} from "../support/blackbox.ts";

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const page = (server: Running, path: string, headers: Record<string, string> = {}) =>
  send(server, path, { accept: "text/html", token: null, headers });
const csp = (res: Res): string => res.headers["content-security-policy"] ?? "";
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/** Sign in with the API key and return the session cookie and its CSRF token. */
const signIn = (server: Running) =>
  Effect.gen(function* () {
    const login = yield* page(server, "/auth/sign-in");
    const signed = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: form({ csrf: csrfOf(login.text), next: "/dashboard", token: TOKEN }),
      headers: { ...FORM, Cookie: firstCookie(login) },
    });
    assert.strictEqual(signed.status, 303);
    const cookie = firstCookie(signed);
    const dashboard = yield* page(server, "/dashboard", { Cookie: cookie });
    assert.strictEqual(dashboard.status, 200);
    return { cookie, csrf: csrfOf(dashboard.text), dashboard };
  });

describe("management pages", () => {
  it.layer(serverLayer())("security", (it) => {
    it.effect("the sign-in page has no script, a real POST form and a CSRF field", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const login = yield* page(server, "/auth/sign-in");
        assert.strictEqual(login.status, 200);
        assert.strictEqual(count(login.text.toLowerCase(), "<script"), 0);
        assert.include(csp(login), "script-src 'none'");
        assert.include(login.text, 'method="post"');
        assert.include(login.text, 'name="csrf"');
        assert.notInclude(login.text, 'id="pb-state"');
        assert.notInclude(login.text, "<noscript");
        assert.isAbove(csrfOf(login.text).length, 10);
      }),
    );

    it.effect("a new API key shows once, on a page with no script", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { cookie, csrf } = yield* signIn(server);
        const minted = yield* send(server, "/cli/auth/keys", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({ csrf, name: "laptop" }),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(minted.status, 200);
        assert.strictEqual(count(minted.text.toLowerCase(), "<script"), 0);
        assert.include(csp(minted), "script-src 'none'");
        assert.notInclude(minted.text, "serializeState");
        assert.notInclude(minted.text, 'id="pb-state"');
        const token = /pb_[A-Za-z0-9_-]+/u.exec(minted.text)?.[0] ?? "";
        assert.isAbove(token.length, 10);
        assert.strictEqual(count(minted.text, token), 1);

        // The key list shows the name and never the secret again.
        const keys = yield* page(server, "/cli/auth", { Cookie: cookie });
        assert.strictEqual(keys.status, 200);
        assert.include(keys.text, "laptop");
        assert.notInclude(keys.text, token);
        assert.include(csp(keys), "nonce-");
      }),
    );

    it.effect("the key form posts with the CSRF token and a request without it fails", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { cookie } = yield* signIn(server);
        const refused = yield* send(server, "/cli/auth/keys", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({ name: "no-csrf" }),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(refused.status, 403);
        assert.notMatch(refused.text, /pb_[A-Za-z0-9_-]{10,}/u);
      }),
    );

    it.effect("the activate page keeps the confirmation step and real forms", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { cookie, csrf } = yield* signIn(server);
        const started = yield* api(server, "/api/auth/cli/start", {
          json: { clientName: "tester" },
          token: null,
        });
        assert.strictEqual(started.status, 200);
        const code = String(started.body["userCode"]);

        const shown = yield* page(server, `/cli/activate?code=${code}`, { Cookie: cookie });
        assert.strictEqual(shown.status, 200);
        assert.include(shown.text, code);
        assert.include(shown.text, 'action="/cli/activate"');
        assert.include(shown.text, 'method="post"');
        assert.include(shown.text, 'name="confirm"');
        assert.include(shown.text, "tester");

        // Approving without the confirmation box is refused and the page says why.
        const unconfirmed = yield* send(server, "/cli/activate", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({ csrf, code, decision: "approve" }),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(unconfirmed.status, 400);
        assert.include(unconfirmed.text, code);

        const denied = yield* send(server, "/cli/activate", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({ csrf, code, decision: "deny" }),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(denied.status, 200);
      }),
    );

    it.effect("draft titles and descriptions never become markup", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const evil = "<img src=x onerror=alert(1)>";
        const uploaded = yield* api(server, "/api/uploads", {
          json: {
            html:
              `<!doctype html><title>${evil}</title>` +
              '<meta name="viewport" content="width=device-width, initial-scale=1"><p>Body</p>',
            description: "</script><script>alert(2)</script>",
            tags: ["plans"],
          },
        });
        assert.isTrue([200, 201].includes(uploaded.status), JSON.stringify(uploaded.body));
        const { dashboard } = yield* signIn(server);
        const text = dashboard.text;
        assert.notInclude(text, evil);
        assert.notInclude(text, "<script>alert(2)</script>");
        // The only scripts are the JSON state and the nonced bundle.
        const scripts = text.match(/<script\b[^>]*>/giu) ?? [];
        assert.strictEqual(scripts.length, 2);
        assert.isTrue(scripts.every((tag) => /type="(?:application\/json|module)"/u.test(tag)));
        assert.include(csp(dashboard), "nonce-");
      }),
    );

    it.effect("the connect code page is static: no state, no script, script-src 'none'", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { cookie, csrf } = yield* signIn(server);
        const connect = yield* page(server, "/connect", { Cookie: cookie });
        assert.strictEqual(connect.status, 200);
        assert.include(connect.text, 'id="pb-state"');
        assert.include(csp(connect), "nonce-");

        const minted = yield* send(server, "/connect/code", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({ csrf }),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(minted.status, 200);
        const text = minted.text;
        assert.strictEqual(count(text.toLowerCase(), "<script"), 0);
        assert.notInclude(text, 'id="pb-state"');
        assert.notInclude(text, "serializeState");
        assert.notInclude(text, "nonce=");
        assert.include(csp(minted), "script-src 'none'");
        assert.notInclude(csp(minted), "nonce-");
        assert.include(text, "Expires in");
        assert.include(text, "The code works once.");
        assert.include(text, "Generate a new command");
        assert.include(text, 'name="csrf"');
        // The one-time code is in the commands, and the connect page never shows it.
        const code = /pbc_[A-Za-z0-9_-]{10,}/u.exec(text)?.[0] ?? "";
        assert.isAbove(code.length, 10);
        const again = yield* page(server, "/connect", { Cookie: cookie });
        assert.notInclude(again.text, code);

        // Without the CSRF token there is no code.
        const refused = yield* send(server, "/connect/code", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({}),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(refused.status, 403);
        assert.notMatch(refused.text, /pbc_[A-Za-z0-9_-]{10,}/u);
      }),
    );

    it.effect("the draft and share pages escape draft text and keep their forms safe", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const evil = "<img src=x onerror=alert(3)>";
        const uploaded = yield* api(server, "/api/uploads", {
          json: {
            html:
              `<!doctype html><title>${evil}</title>` +
              '<meta name="viewport" content="width=device-width, initial-scale=1"><p>Body</p>',
            description: "</script><script>alert(4)</script>",
          },
        });
        assert.isTrue([200, 201].includes(uploaded.status), JSON.stringify(uploaded.body));
        const draft = uploaded.body["draft"];
        const id = String(
          typeof draft === "object" && draft !== null && "draftId" in draft
            ? draft.draftId
            : uploaded.body["draftId"],
        );
        const { cookie } = yield* signIn(server);
        for (const path of [`/dashboard/drafts/${id}`, `/dashboard/drafts/${id}/share`]) {
          const shown = yield* page(server, path, { Cookie: cookie });
          assert.strictEqual(shown.status, 200, path);
          assert.notInclude(shown.text, evil);
          assert.notInclude(shown.text, "<script>alert(4)</script>");
          const scripts = shown.text.match(/<script\b[^>]*>/giu) ?? [];
          assert.strictEqual(scripts.length, 2, path);
          assert.include(csp(shown), "nonce-");
        }
        // The share page draws the panel on the server, so it works before the script runs.
        const share = yield* page(server, `/dashboard/drafts/${id}/share`, { Cookie: cookie });
        assert.include(share.text, "People with access");
        assert.include(share.text, "General access");
        const json = yield* send(server, `/dashboard/drafts/${id}/share?format=json`, {
          accept: "application/json",
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(json.status, 200);
        assert.notInclude(json.text, "panelHtml");
        assert.include(json.text, '"visibility"');

        // Delete without the CSRF token fails and the draft stays.
        const refused = yield* send(server, `/dashboard/drafts/${id}/delete`, {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({}),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(refused.status, 403);
        const still = yield* page(server, `/dashboard/drafts/${id}`, { Cookie: cookie });
        assert.strictEqual(still.status, 200);
      }),
    );
  });
});
