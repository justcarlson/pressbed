/**
 * OpenID Connect sign-in and role checks, tested end to end against `main.ts`: a real server
 * process, a real fake identity provider on loopback, plain HTTP. These cases replaced the Python
 * suite `test_oidc_rbac.py`, which ran against `tailplan_server.py`.
 *
 * Invariants kept here: the PKCE sign-in flow, deny by default, state checks, role-based reads of a
 * draft, email grants, the session viewer gate, sign-out and back-channel logout.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { FakeIdp, CLIENT_ID, CLIENT_SECRET } from "../../core/test/support/fake-idp.ts";
import { api, csrfOf, send, startServer, TOKEN } from "./support/blackbox.ts";
import type { Req, Res, Running } from "./support/blackbox.ts";

const HTML_DOC =
  '<!doctype html><title>Role page</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>Body</p>';

const POLICY = JSON.stringify({
  legacy_workspace: "owner",
  default_workspace: "team",
  rules: [
    { match: { group: "staff" }, workspaces: { team: "editor" }, default_workspace: "team" },
    { match: { group: "readers" }, workspaces: { team: "viewer" } },
    { match: { group: "outsiders" } },
    { match: { email: "boss@example.test" }, workspaces: { team: "viewer" } },
  ],
});

const BASE_CLAIMS = {
  sub: "user-1",
  email: "user@example.test",
  email_verified: true,
  name: "Test User",
  groups: ["staff"],
};

const text = (server: Running, path: string, req: Req = {}) =>
  send(server, path, { accept: "text/html", token: null, ...req });

const form = (fields: Readonly<Record<string, string>>): Req => ({
  body: new URLSearchParams(fields).toString(),
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
});

/** A server that trusts a fresh fake identity provider, with a policy and session viewers. */
const withOidc = <A, E>(body: (server: Running, idp: FakeIdp) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const idp = yield* Effect.acquireRelease(
        Effect.promise(() => FakeIdp.start()),
        (started) => Effect.promise(() => started.close()),
      );
      const server = yield* startServer({
        files: {
          "policy.json": POLICY,
          "session-secret": "dedicated-session-secret-for-tests",
          "client-secret": CLIENT_SECRET,
        },
        args: [
          "--oidc-issuer",
          idp.issuer,
          "--oidc-client-id",
          CLIENT_ID,
          "--oidc-client-secret-file",
          "{dir}/client-secret",
          "--session-secret-file",
          "{dir}/session-secret",
          "--oidc-allow-private-issuer",
          "--rbac-policy-file",
          "{dir}/policy.json",
          "--viewer-auth-mode",
          "session",
        ],
      });
      return yield* body(server, idp);
    }),
  );

const sessionCookie = (res: Res): string =>
  /pressbed_session=[^;,\s]+/u.exec(res.headers["set-cookie"] ?? "")?.[0] ?? "";

/** Start a sign-in, let the fake provider approve it, and return the callback answer. */
const attempt = (
  server: Running,
  idp: FakeIdp,
  claims: Readonly<Record<string, unknown>> = {},
  tamper: (callback: URL) => void = () => undefined,
) =>
  Effect.gen(function* () {
    idp.claims = { ...BASE_CLAIMS, ...claims };
    const start = yield* text(server, "/auth/oidc/start?next=/dashboard");
    assert.strictEqual(start.status, 302);
    const flow = (start.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    const hop = yield* Effect.promise(() =>
      idp.command({ op: "authorize", url: start.headers["location"] }),
    );
    const callback = new URL(String(hop["location"]));
    tamper(callback);
    const done = yield* text(server, callback.pathname + callback.search, {
      headers: { Cookie: flow },
    });
    return { start, done };
  });

const login = (server: Running, idp: FakeIdp, claims: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function* () {
    const { done } = yield* attempt(server, idp, claims);
    assert.strictEqual(done.status, 303, done.text);
    const cookie = sessionCookie(done);
    assert.isAbove(cookie.length, 20);
    return cookie;
  });

const upload = (server: Running, payload: Readonly<Record<string, unknown>>) =>
  api(server, "/api/uploads", { json: payload, token: TOKEN });

const draftOf = (res: { readonly status: number; readonly body: unknown }): string => {
  assert.include([200, 201], res.status, JSON.stringify(res.body));
  return String((res.body as { readonly draftId?: unknown }).draftId);
};

describe("OIDC sign-in and role checks", () => {
  it.effect("signs in with PKCE and opens a session that sign-out revokes", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const resource = yield* api(server, "/.well-known/oauth-protected-resource/mcp", {
          token: null,
        });
        assert.deepStrictEqual(resource.body["authorization_servers"], [idp.issuer]);
        const { start, done } = yield* attempt(server, idp);
        const query = new URL(start.headers["location"] ?? "").searchParams;
        assert.strictEqual(query.get("code_challenge_method"), "S256");
        assert.strictEqual(query.get("client_id"), CLIENT_ID);
        assert.include((query.get("scope") ?? "").split(" "), "openid");
        const flowCookie = start.headers["set-cookie"] ?? "";
        for (const attribute of ["HttpOnly", "SameSite=Lax", "Path=/auth/oidc/"]) {
          assert.include(flowCookie, attribute);
        }
        assert.strictEqual(done.status, 303);
        const token = idp.tokenRequests.at(-1);
        assert.isTrue(token?.authorization?.startsWith("Basic "));
        assert.isDefined(token?.form["code_verifier"]);

        const cookie = sessionCookie(done);
        const dash = yield* text(server, "/dashboard", { headers: { Cookie: cookie } });
        assert.strictEqual(dash.status, 200);
        assert.include(dash.text, "Test User");
        const csrf = csrfOf(dash.text);
        const out = yield* text(server, "/auth/sign-out", {
          method: "POST",
          ...form({ csrf }),
          headers: { ...form({ csrf }).headers, Cookie: cookie },
        });
        assert.strictEqual(out.status, 303);
        const after = yield* text(server, "/dashboard", { headers: { Cookie: cookie } });
        assert.notInclude(after.text, "Test User");
        assert.include(after.text, "Sign in");
      }),
    ),
  );

  it.effect("keeps a hostile next path off the redirect and denies a changed state", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        idp.claims = BASE_CLAIMS;
        const start = yield* text(server, "/auth/oidc/start?next=//evil.test");
        const flow = (start.headers["set-cookie"] ?? "").split(";")[0] ?? "";
        const hop = yield* Effect.promise(() =>
          idp.command({ op: "authorize", url: start.headers["location"] }),
        );
        const callback = new URL(String(hop["location"]));
        const ok = yield* text(server, callback.pathname + callback.search, {
          headers: { Cookie: flow },
        });
        assert.strictEqual(ok.status, 303);
        assert.strictEqual(ok.headers["location"], `http://127.0.0.1:${server.port}/dashboard`);

        const changed = yield* attempt(server, idp, {}, (url) =>
          url.searchParams.set("state", "forged-state"),
        );
        assert.strictEqual(changed.done.status, 403);
        assert.strictEqual(sessionCookie(changed.done), "");
      }),
    ),
  );

  it.effect("denies a user that no rule names and lets a rule without roles sign in", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const stranger = yield* attempt(server, idp, { groups: ["nobody"] });
        assert.strictEqual(stranger.done.status, 403);
        assert.strictEqual(sessionCookie(stranger.done), "");
        const outsider = yield* attempt(server, idp, { sub: "user-2", groups: ["outsiders"] });
        assert.strictEqual(outsider.done.status, 303);
        // An email rule counts only when the provider says the email is verified: boolean `true`.
        const boss = { sub: "user-3", email: "boss@example.test", groups: [] };
        for (const unverified of [false, "true", undefined]) {
          const denied = yield* attempt(server, idp, { ...boss, email_verified: unverified });
          assert.strictEqual(denied.done.status, 403, String(unverified));
          assert.strictEqual(sessionCookie(denied.done), "");
        }
        const verified = yield* attempt(server, idp, { ...boss, email_verified: true });
        assert.strictEqual(verified.done.status, 303);
      }),
    ),
  );

  it.effect("reads a team draft by role and turns everyone else away", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const draft = draftOf(
          yield* upload(server, { html: HTML_DOC, workspace: "team", visibility: "workspace" }),
        );
        const path = `/d/${draft}`;
        const anon = yield* text(server, path);
        assert.strictEqual(anon.status, 302);
        assert.include(anon.headers["location"] ?? "", `/auth/sign-in?next=${path}`);
        const anonApi = yield* api(server, path, { token: null });
        assert.strictEqual(anonApi.status, 401);

        const reader = yield* login(server, idp, { sub: "reader", groups: ["readers"] });
        const read = yield* text(server, path, { headers: { Cookie: reader } });
        assert.strictEqual(read.status, 200);
        assert.include(read.text, "<p>Body</p>");

        const outsider = yield* login(server, idp, { sub: "outsider", groups: ["outsiders"] });
        const denied = yield* text(server, path, { headers: { Cookie: outsider } });
        assert.notStrictEqual(denied.status, 200);
        assert.notInclude(denied.text, "<p>Body</p>");
      }),
    ),
  );

  it.effect("lets an email grant open a private draft until the grant is revoked", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const draft = draftOf(
          yield* upload(server, { html: HTML_DOC, workspace: "team", visibility: "private" }),
        );
        const path = `/d/${draft}`;
        const guest = yield* login(server, idp, {
          sub: "guest",
          email: "guest@example.test",
          groups: ["outsiders"],
        });
        const before = yield* text(server, path, { headers: { Cookie: guest } });
        assert.notStrictEqual(before.status, 200);
        assert.notInclude(before.text, "<p>Body</p>");

        const grant = yield* api(server, `/api/drafts/${draft}/sharing/grants`, {
          json: { type: "email", value: "guest@example.test", role: "viewer" },
        });
        assert.strictEqual(grant.status, 200);
        const during = yield* text(server, path, { headers: { Cookie: guest } });
        assert.strictEqual(during.status, 200);
        assert.include(during.text, "<p>Body</p>");

        const revoke = yield* api(server, `/api/drafts/${draft}/sharing/grants`, {
          method: "DELETE",
          json: { type: "email", value: "guest@example.test" },
        });
        assert.strictEqual(revoke.status, 200);
        const after = yield* text(server, path, { headers: { Cookie: guest } });
        assert.notStrictEqual(after.status, 200);
        assert.notInclude(after.text, "<p>Body</p>");
      }),
    ),
  );

  it.effect("sends a viewer of a file to its /f/ link and of a page to its share page", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const bytes = Uint8Array.from({ length: 200 }, (_, index) => (index * 5 + 1) % 251);
        const sha = createHash("sha256").update(bytes).digest("hex");
        yield* api(server, `/api/blobs/${sha}`, {
          method: "PUT",
          bytes,
          headers: { "Content-Type": "video/mp4" },
        });
        const made = yield* api(server, "/api/files", {
          json: {
            sha256: sha,
            filename: "clip.mp4",
            mimeType: "video/mp4",
            title: "clip.mp4",
            visibility: "private",
            workspace: "team",
          },
        });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        const file = String(made.body["draft"]["draftId"]);
        const page = draftOf(
          yield* upload(server, { html: HTML_DOC, workspace: "team", visibility: "private" }),
        );
        const guest = yield* login(server, idp, {
          sub: "guest",
          email: "guest@example.test",
          groups: ["outsiders"],
        });
        for (const id of [file, page]) {
          const grant = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
            json: { type: "email", value: "guest@example.test", role: "viewer" },
          });
          assert.strictEqual(grant.status, 200);
        }
        const where = (path: string) =>
          text(server, path, { headers: { Cookie: guest } }).pipe(
            Effect.map((res) => `${res.status} ${res.headers["location"] ?? ""}`),
          );
        const sees = (location: string, target: string) => {
          assert.match(location, /^30[23] /u);
          assert.strictEqual(new URL(location.slice(4), "http://x").pathname, target);
        };
        sees(yield* where(`/dashboard/drafts/${file}`), `/f/${file}`);
        sees(yield* where(`/dashboard/drafts/${file}/share`), `/f/${file}`);
        sees(yield* where(`/dashboard/drafts/${page}`), `/d/${page}/share`);
        sees(yield* where(`/dashboard/drafts/${page}/share`), `/d/${page}/share`);

        // The owner's sharing JSON names the same real link.
        const sharing = yield* api(server, `/api/drafts/${file}/sharing`);
        assert.match(String(sharing.body["publicUrl"]), new RegExp(`/f/${file}$`, "u"));
        assert.strictEqual(sharing.body["shareUrl"], sharing.body["publicUrl"]);
      }),
    ),
  );

  it.effect("lets a collaborator with a grant poll the pipeline of a shared asset", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const bytes = Uint8Array.from({ length: 300 }, (_, index) => (index * 7 + 3) % 251);
        const sha = createHash("sha256").update(bytes).digest("hex");
        const stored = yield* api(server, `/api/blobs/${sha}`, {
          method: "PUT",
          bytes,
          headers: { "Content-Type": "video/mp4" },
        });
        assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
        const made = yield* api(server, "/api/files", {
          json: {
            sha256: sha,
            filename: "clip.mp4",
            mimeType: "video/mp4",
            title: "clip.mp4",
            visibility: "private",
            workspace: "team",
          },
        });
        const draft = String((made.body as { draft?: { draftId?: unknown } }).draft?.draftId);
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        const path = `/api/drafts/${draft}/pipeline`;
        // As the page does: the session cookie and its CSRF token, no bearer.
        const csrfFor = (cookie: string) =>
          text(server, "/dashboard", { headers: { Cookie: cookie } }).pipe(
            Effect.map((page) => csrfOf(page.text)),
          );
        const poll = (cookie: string) =>
          Effect.flatMap(csrfFor(cookie), (csrf) =>
            api(server, path, {
              accept: "application/json",
              token: null,
              headers: { Cookie: cookie, "X-CSRF-Token": csrf },
            }),
          );

        const guest = yield* login(server, idp, {
          sub: "guest",
          email: "guest@example.test",
          groups: ["outsiders"],
        });
        assert.strictEqual((yield* poll(guest)).status, 404);

        const grant = yield* api(server, `/api/drafts/${draft}/sharing/grants`, {
          json: { type: "email", value: "guest@example.test", role: "viewer" },
        });
        assert.strictEqual(grant.status, 200);
        const read = yield* poll(guest);
        assert.strictEqual(read.status, 200, JSON.stringify(read.body));
        assert.isString(read.body["draft"]["pipelineStatus"]);
        assert.isNumber(read.body["draft"]["pipelineTotal"]);
        assert.notProperty(read.body["draft"], "draftId");
        // The owner-only detail route is still closed to the collaborator.
        const detail = yield* send(server, `/api/drafts/${draft}`, {
          accept: "application/json",
          token: null,
          headers: { Cookie: guest },
        });
        assert.notStrictEqual(detail.status, 200);

        yield* api(server, `/api/drafts/${draft}/sharing/grants`, {
          method: "DELETE",
          json: { type: "email", value: "guest@example.test" },
        });
        assert.strictEqual((yield* poll(guest)).status, 404);
      }),
    ),
  );

  it.effect("ends one session or every session of a user on a back-channel logout", () =>
    withOidc((server, idp) =>
      Effect.gen(function* () {
        const first = yield* login(server, idp, { sid: "idp-session-1" });
        const second = yield* login(server, idp, { sid: "idp-session-2" });
        const open = (cookie: string) =>
          text(server, "/dashboard", { headers: { Cookie: cookie } }).pipe(
            Effect.map((res) => res.text.includes("Test User")),
          );
        assert.isTrue(yield* open(first));
        assert.isTrue(yield* open(second));

        for (const bad of ["", "x.y.z", idp.logoutToken({ events: null })]) {
          const rejected = yield* text(server, "/auth/oidc/backchannel-logout", {
            method: "POST",
            ...form({ logout_token: bad }),
          });
          assert.strictEqual(rejected.status, 400, bad);
        }

        const one = yield* text(server, "/auth/oidc/backchannel-logout", {
          method: "POST",
          ...form({ logout_token: idp.logoutToken({ sub: null, sid: "idp-session-1" }) }),
        });
        assert.strictEqual(one.status, 200);
        assert.isFalse(yield* open(first));
        assert.isTrue(yield* open(second));

        const all = yield* text(server, "/auth/oidc/backchannel-logout", {
          method: "POST",
          ...form({ logout_token: idp.logoutToken() }),
        });
        assert.strictEqual(all.status, 200);
        assert.isFalse(yield* open(second));
      }),
    ),
  );
});
