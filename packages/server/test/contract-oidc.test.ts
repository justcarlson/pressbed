/**
 * OpenID Connect sign-in and role checks, tested end to end against `main.ts`: a real server
 * process, a real fake identity provider on loopback, plain HTTP. These cases replaced the Python
 * suite `test_oidc_rbac.py`, which ran against `tailplan_server.py`.
 *
 * Invariants kept here: the PKCE sign-in flow, deny by default, state checks, role-based reads of a
 * draft, email grants, the session viewer gate, sign-out and back-channel logout.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schedule } from "effect";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store/store.ts";
import { BASE, storeLayer, tempDir } from "./support/harness.ts";
import { FakeIdp, CLIENT_ID, CLIENT_SECRET } from "../../core/test/support/fake-idp.ts";
import {
  api,
  csrfOf,
  openEventStream,
  send,
  startServer,
  TOKEN,
  until,
} from "./support/blackbox.ts";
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
const withOidc = <A, E>(
  body: (server: Running, idp: FakeIdp) => Effect.Effect<A, E>,
  policy: (issuer: string) => string = () => POLICY,
  dataDir?: string,
  args: ReadonlyArray<string> = [],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const idp = yield* Effect.acquireRelease(
        Effect.promise(() => FakeIdp.start()),
        (started) => Effect.promise(() => started.close()),
      );
      const server = yield* startServer({
        dataDir,
        files: {
          "policy.json": policy(idp.issuer),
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
          ...args,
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
    assert.strictEqual(callback.pathname, "/auth/oidc/callback");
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

describe("OIDC sign-in and role checks", { timeout: 30_000 }, () => {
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

const RESOURCE = "https://docs.example.com/mcp";
const PERSONAL = { sub: "member-1", groups: ["members", "operators"] };
const SECOND = { sub: "member-2", groups: ["members"] };
const OPERATOR = { sub: "operator", groups: ["operators"] };
const STATIC = { sub: "writer", groups: ["editors", "project"] };
const now = () => Math.floor(Date.now() / 1000);

const withPersonal = <A, E>(
  body: (
    server: Running,
    idp: FakeIdp,
    save: (grants: readonly string[], id?: string, ttl?: number) => void,
  ) => Effect.Effect<A, E>,
  dataDir?: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = join(yield* tempDir, "grants.json");
      const save = (issuer: string, subjects: readonly string[], id = "first", ttl = 120) =>
        writeFileSync(
          file,
          JSON.stringify({
            grants: subjects.map((subject) => ({
              issuer,
              subject,
              group: subject === STATIC.sub ? "editors" : "members",
              grant_id: id + "-" + subject,
              expires_at: now() + ttl,
            })),
          }),
        );
      return yield* withOidc(
        (server, idp) =>
          body(server, idp, (subjects, id, ttl) => save(idp.issuer, subjects, id, ttl)),
        (issuer) => {
          save(issuer, [PERSONAL.sub, SECOND.sub, STATIC.sub]);
          return JSON.stringify({
            personal_workspaces: {
              bindings: [
                { issuer, subject: "creator", workspace: "owner", account_id: "local" },
                {
                  issuer,
                  subject: STATIC.sub,
                  workspace: "notebook",
                  account_id: "ab".repeat(16),
                  group: "editors",
                  required_groups: ["project"],
                },
              ],
              group: "members",
              grants_file: file,
              mcp_resource: RESOURCE,
            },
            rules: [
              {
                match: { group: "operators" },
                instance_role: "admin",
                workspaces: { team: "admin" },
              },
              { match: { group: "editors" }, workspaces: { team: "editor" } },
              { match: { tailscale_login: BASE_CLAIMS.email }, workspaces: { team: "editor" } },
              { match: { group: "operators" }, workspaces: { ops: "editor" } },
              { match: { email: "alias@example.test" }, workspaces: { aliased: "editor" } },
              {
                match: { group: "members", email: "alias@example.test" },
                workspaces: { aliased: "editor" },
              },
            ],
          });
        },
        dataDir,
        [
          "--auth-modes",
          "api_key,tailscale,oidc",
          "--trust-tailscale-identity",
          "--tailscale-viewer",
          "--owner-login",
          BASE_CLAIMS.email,
        ],
      );
    }),
  );

const credentials = (server: Running, idp: FakeIdp, claims: Record<string, unknown>) =>
  Effect.gen(function* () {
    const Cookie = yield* login(server, idp, claims);
    const dash = yield* text(server, "/dashboard", { headers: { Cookie } });
    assert.strictEqual(dash.status, 200);
    const browser = { token: null, headers: { Cookie, "X-CSRF-Token": csrfOf(dash.text) } };
    const key = yield* api(server, "/api/api-keys", { ...browser, json: { name: "device" } });
    assert.strictEqual(key.status, 201);
    return { browser, token: String(key.body["token"]) };
  });

const mcp = (server: Running, token: string, name: string, args: unknown = {}) =>
  api(server, "/mcp", {
    token,
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });

const delegated = (idp: FakeIdp, sub: string) => ({
  active: true,
  sub,
  client_id: CLIENT_ID,
  iss: idp.issuer,
  aud: [RESOURCE],
  iat: now(),
  exp: now() + 300,
  token_type: "Bearer",
  scope: "pressbed:read",
});

describe("personal workspaces", { timeout: 30_000 }, () => {
  it.effect(
    "checks each live subscriber after withdrawal while the issuer still accepts the bearer",
    () =>
      withPersonal((server, idp, save) =>
        Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* credentials(server, idp, OPERATOR);
            const member = yield* credentials(server, idp, SECOND);
            const made = yield* api(server, "/api/a", {
              token: writer.token,
              json: { title: "Shared", visibility: "private" },
            });
            assert.strictEqual(made.status, 200);
            const id = String(made.body["artifact"].id);
            const granted = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
              token: writer.token,
              json: { type: "email", value: BASE_CLAIMS.email, role: "viewer" },
            });
            assert.strictEqual(granted.status, 200);
            const path = `/api/events?a=${id}`;
            const joined = yield* openEventStream(server, path, { token: member.token });
            const owner = yield* openEventStream(server, path, { token: writer.token });
            assert.deepStrictEqual([joined.status, owner.status], [200, 200]);
            const write = (name: string) =>
              api(server, `/api/a/${id}/d/notes/${name}`, {
                token: writer.token,
                method: "PUT",
                json: { name },
              });
            assert.strictEqual((yield* write("before")).status, 200);
            assert.isTrue(
              yield* until(
                () =>
                  joined.text().includes("notes/before") && owner.text().includes("notes/before"),
              ),
            );
            idp.accessTokens.set("delegation", delegated(idp, SECOND.sub));
            const delegatedRead = () => mcp(server, "delegation", "list_drafts");
            assert.strictEqual((yield* delegatedRead()).status, 200);
            save([]);
            assert.strictEqual((yield* write("after")).status, 200);
            assert.strictEqual((yield* delegatedRead()).status, 401);
            assert.isTrue(
              yield* until(() => owner.text().includes("notes/after") && joined.ended()),
            );
            assert.include(joined.text(), "event: revoked");
            assert.notInclude(joined.text(), "notes/after");
            assert.isFalse(owner.ended());
          }),
        ),
      ),
  );
  it.effect("keeps a trusted proxy login separate from OIDC subjects with the same email", () =>
    withPersonal((server, idp) =>
      Effect.gen(function* () {
        const headers = { "Tailscale-User-Login": BASE_CLAIMS.email };
        const passive = { token: null, proxy: true, headers };
        const page = yield* text(server, "/auth/sign-in", passive);
        const posted = form({ csrf: csrfOf(page.text), method: "tailscale", next: "/dashboard" });
        const signIn = yield* text(server, "/auth/sign-in", {
          ...posted,
          proxy: true,
          method: "POST",
          headers: {
            ...headers,
            ...posted.headers,
            Cookie: (page.headers["set-cookie"] ?? "").split(";")[0] ?? "",
          },
        });
        assert.strictEqual(signIn.status, 303);
        const Cookie = sessionCookie(signIn);
        const dashboard = yield* text(server, "/dashboard", { proxy: true, headers: { Cookie } });
        const signed = {
          token: null,
          proxy: true,
          headers: { ...headers, Cookie, "X-CSRF-Token": csrfOf(dashboard.text) },
        };
        const who = yield* api(server, "/api/me", signed);
        assert.strictEqual(who.status, 200);
        assert.notStrictEqual(who.body["accountId"], "local");
        assert.deepStrictEqual(who.body["publishWorkspaces"], ["team"]);
        const writer = yield* credentials(server, idp, STATIC);
        const member = yield* credentials(server, idp, SECOND);
        for (const token of [TOKEN, writer.token, member.token]) {
          const id = draftOf(
            yield* api(server, "/api/uploads", { token, json: { html: HTML_DOC } }),
          );
          for (const caller of [passive, signed]) {
            for (const path of [
              `/d/${id}/`,
              `/d/${id}/share`,
              `/d/${id}/preview.png`,
              `/api/drafts/${id}`,
              `/api/drafts/${id}/sharing`,
            ]) {
              const denied = yield* send(server, path, caller);
              assert.include([401, 404], denied.status, path);
              assert.notInclude(denied.text, "Role page");
              assert.notInclude(denied.text, "<p>Body</p>");
            }
          }
        }
        const shared = draftOf(
          yield* upload(server, { html: HTML_DOC, workspace: "team", visibility: "workspace" }),
        );
        for (const caller of [passive, signed]) {
          assert.include((yield* send(server, `/d/${shared}/`, caller)).text, "<p>Body</p>");
        }
      }),
    ),
  );
  it.effect("protects a pre-existing workspace-visible page and retains its owner's key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dataDir = join(yield* tempDir, "data");
        const { ref, token } = yield* Effect.gen(function* () {
          const store = yield* Store;
          const accountId = "ab".repeat(16);
          yield* store.ensureAccount(accountId, "Writer");
          const page = yield* store.upsert({
            accountId,
            baseUrl: BASE,
            workspace: "notebook",
            visibility: "workspace",
            html: HTML_DOC.replace("Body", "Earlier content"),
          });
          assert.strictEqual(
            (yield* store.resolveDraft(String(page["draftId"])))?.["visibility"],
            "workspace",
          );
          const key = yield* store.createKey(accountId, "existing", null);
          return { ref: String(page["draftId"]), token: String(key["token"]) };
        }).pipe(Effect.provide(storeLayer(dataDir)));
        yield* withPersonal(
          (server, idp) =>
            Effect.gen(function* () {
              const path = `/d/${ref}/`;
              const detail = `/api/drafts/${ref}`;
              const sharing = detail + "/sharing";
              assert.include((yield* send(server, path, { token })).text, "Earlier content");
              assert.strictEqual(
                (yield* api(server, sharing, { token })).body["visibility"],
                "private",
              );
              assert.strictEqual((yield* send(server, path, { token: null })).status, 401);
              const admin = yield* credentials(server, idp, OPERATOR);
              const member = yield* credentials(server, idp, {
                sub: "other-writer",
                groups: ["editors"],
              });
              for (const caller of [{ token: TOKEN }, admin.browser, member.browser]) {
                const page = yield* send(server, path, caller);
                assert.strictEqual(page.status, 404);
                assert.notInclude(page.text, "Earlier content");
                assert.strictEqual((yield* api(server, detail, caller)).status, 404);
                assert.strictEqual((yield* api(server, sharing, caller)).status, 404);
              }
              for (const key of [TOKEN, admin.token, member.token]) {
                for (const tool of ["get_draft", "read_text"]) {
                  assert.isTrue((yield* mcp(server, key, tool, { ref })).body["result"].isError);
                }
              }
              const writer = yield* credentials(server, idp, STATIC);
              assert.include((yield* send(server, path, writer.browser)).text, "Earlier content");
              assert.include((yield* send(server, path, { token })).text, "Earlier content");
            }),
          dataDir,
        );
      }),
    ),
  );
  it.live(
    "introspects delegated MCP tokens on every call and limits their resource, subject, time and scope",
    () =>
      withPersonal((server, idp, save) =>
        Effect.gen(function* () {
          const metadata = yield* api(server, "/.well-known/oauth-protected-resource/mcp", {
            token: null,
          });
          assert.strictEqual(metadata.body["resource"], RESOURCE);
          const { token } = yield* credentials(server, idp, SECOND);
          const other = yield* credentials(server, idp, PERSONAL);
          const access = delegated(idp, SECOND.sub);
          const write = () =>
            mcp(server, "client-access", "pressbed_put_doc", { content: "# Synthetic page" });
          const read = () => mcp(server, "client-access", "list_drafts");
          for (const change of [
            { active: false },
            { client_id: "untrusted" },
            { iss: "https://other.example.com" },
            { aud: [RESOURCE, idp.issuer] },
            { aud: RESOURCE + "/" },
            { sub: "missing" },
            { iat: 1 },
            { exp: now() - 1 },
            { scope: "pressbed:write" },
            { scope: "openid pressbed:read" },
            { token_type: "refresh_token" },
            { token_use: "refresh_token" },
          ]) {
            idp.accessTokens.set("client-access", { ...access, ...change });
            assert.strictEqual((yield* read()).status, 401);
          }
          idp.accessTokens.set("client-access", access);
          assert.strictEqual((yield* write()).status, 403);
          assert.isFalse((yield* read()).body["result"].isError);
          assert.strictEqual(
            (yield* api(server, "/api/me", { token: "client-access" })).status,
            401,
          );
          idp.accessTokens.set("client-access", {
            ...access,
            scope: "pressbed:read pressbed:write",
          });
          const made = yield* write();
          assert.isFalse(made.body["result"]?.isError, JSON.stringify(made.body));
          const ref = String(made.body["result"].structuredContent.draftId);
          assert.strictEqual((yield* send(server, `/d/${ref}/`, { token })).status, 200);
          assert.strictEqual(
            (yield* send(server, `/d/${ref}/`, { token: other.token })).status,
            404,
          );
          assert.isFalse(
            (yield* mcp(server, "client-access", "read_text", { ref })).body["result"].isError,
          );
          idp.accessTokens.delete("client-access");
          assert.strictEqual((yield* read()).status, 401);
          idp.accessTokens.set("client-access", access);
          save([]);
          assert.strictEqual((yield* read()).status, 401);
          save([SECOND.sub], "second");
          assert.strictEqual((yield* read()).status, 401);
          yield* login(server, idp, SECOND);
          assert.strictEqual((yield* read()).status, 401);
          const renewed = yield* Effect.gen(function* () {
            idp.accessTokens.set("renewed", delegated(idp, SECOND.sub));
            const res = yield* mcp(server, "renewed", "list_drafts");
            return res.status === 200 ? res : yield* Effect.fail(res.status);
          }).pipe(
            Effect.retry({
              schedule: Schedule.max([Schedule.spaced("25 millis"), Schedule.during("5 seconds")]),
              while: (status) => status === 401,
            }),
          );
          assert.strictEqual(renewed.status, 200);
          assert.strictEqual((yield* read()).status, 401);
        }),
      ),
  );

  it.effect("keeps group collaboration after enrollment and inherits nothing else", () =>
    withPersonal((server, idp) =>
      Effect.gen(function* () {
        const editor = yield* credentials(server, idp, { sub: "another", groups: ["editors"] });
        const team = draftOf(
          yield* api(server, "/api/uploads", {
            token: editor.token,
            json: { html: HTML_DOC, workspace: "team", visibility: "workspace" },
          }),
        );
        const before = yield* credentials(server, idp, { ...SECOND, groups: ["editors"] });
        assert.strictEqual((yield* send(server, `/d/${team}/`, before.browser)).status, 200);
        const joined = yield* credentials(server, idp, {
          ...SECOND,
          email: "alias@example.test",
          groups: ["members", "editors"],
        });
        const me = (yield* api(server, "/api/me", { token: joined.token })).body;
        const own = String(me["defaultWorkspace"]);
        assert.match(own, /^personal-[a-f0-9]{32}$/u);
        assert.deepStrictEqual(me["publishWorkspaces"], [own, "team"]);
        assert.isNull(me["instanceRole"]);
        assert.strictEqual((yield* send(server, `/d/${team}/`, joined.browser)).status, 200);
        const publish = (workspace: string) =>
          api(server, "/api/uploads", {
            token: joined.token,
            json: { html: HTML_DOC, workspace },
          });
        assert.strictEqual((yield* publish("team")).status, 201);
        for (const denied of ["ops", "aliased", "owner", "notebook"]) {
          assert.strictEqual((yield* publish(denied)).status, 403, denied);
        }
        const operator = yield* credentials(server, idp, PERSONAL);
        const theirs = (yield* api(server, "/api/me", { token: operator.token })).body;
        assert.deepStrictEqual(theirs["publishWorkspaces"], [theirs["defaultWorkspace"]]);
        assert.strictEqual((yield* send(server, `/d/${team}/`, operator.browser)).status, 404);
      }),
    ),
  );

  it.effect(
    "keeps static access independent of delegated consent and refuses implicit access to private pages",
    () =>
      withPersonal((server, idp, save) =>
        Effect.gen(function* () {
          const editor = yield* credentials(server, idp, { sub: "another", groups: ["editors"] });
          const first = yield* credentials(server, idp, { ...STATIC, groups: ["editors"] });
          const call = () => mcp(server, "delegation", "list_drafts");
          idp.accessTokens.set("delegation", delegated(idp, STATIC.sub));
          assert.strictEqual((yield* call()).status, 401);
          const writer = yield* credentials(server, idp, STATIC);
          idp.accessTokens.set("delegation", delegated(idp, STATIC.sub));
          assert.isFalse((yield* call()).body["result"].isError);
          const draft = yield* api(server, "/api/uploads", {
            token: writer.token,
            json: { html: HTML_DOC },
          });
          assert.strictEqual(draft.body["workspace"], "notebook");
          const ref = draftOf(draft);
          const path = `/d/${ref}/`;
          assert.strictEqual((yield* send(server, path, { token: null })).status, 401);
          for (const token of [TOKEN, editor.token]) {
            const denied = yield* send(server, path, { token });
            assert.strictEqual(denied.status, 404);
            assert.notInclude(denied.text, "<p>Body</p>");
            assert.strictEqual(
              (yield* api(server, `/api/drafts/${ref}/sharing`, { token })).status,
              404,
            );
          }
          save([]);
          assert.strictEqual((yield* call()).status, 401);
          assert.include((yield* send(server, path, { token: first.token })).text, "<p>Body</p>");
          assert.strictEqual((yield* api(server, "/api/me", writer.browser)).status, 200);
          const shared = draftOf(
            yield* api(server, "/api/uploads", {
              token: first.token,
              json: { html: HTML_DOC, workspace: "team", visibility: "workspace" },
            }),
          );
          assert.strictEqual((yield* send(server, `/d/${shared}/`, editor.browser)).status, 200);
        }),
      ),
  );
  it.effect(
    "isolates owners from other subjects and instance admins while preserving shared publishing",
    () =>
      withPersonal((server, idp) =>
        Effect.gen(function* () {
          const first = yield* credentials(server, idp, PERSONAL);
          const second = yield* credentials(server, idp, SECOND);
          const operator = yield* credentials(server, idp, OPERATOR);
          const owner = yield* credentials(server, idp, { sub: "creator", groups: [] });
          const me = (token: string) => api(server, "/api/me", { token });
          const mine = (yield* me(first.token)).body;
          const workspace = String(mine["defaultWorkspace"]);
          assert.match(workspace, /^personal-[a-f0-9]{32}$/u);
          assert.deepStrictEqual(mine["publishWorkspaces"], [workspace]);
          assert.isNull(mine["instanceRole"]);
          assert.notStrictEqual((yield* me(second.token)).body["defaultWorkspace"], workspace);
          assert.strictEqual((yield* me(owner.token)).body["accountId"], "local");
          const admin = yield* me(operator.token);
          assert.strictEqual(admin.body["instanceRole"], "admin");
          assert.notInclude(admin.body["publishWorkspaces"], "owner");
          const page = yield* api(server, "/api/uploads", {
            token: first.token,
            json: { html: HTML_DOC },
          });
          const ref = draftOf(page);
          assert.strictEqual(page.body["workspace"], workspace);
          assert.strictEqual(page.body["visibility"], "private");
          assert.strictEqual((yield* send(server, `/d/${ref}`, first.browser)).status, 200);
          const old = draftOf(yield* upload(server, { html: HTML_DOC }));
          assert.strictEqual((yield* send(server, `/d/${old}`, owner.browser)).status, 200);
          assert.strictEqual((yield* send(server, `/d/${old}`, operator.browser)).status, 404);
          for (const token of [operator.token, second.token, owner.token]) {
            assert.strictEqual((yield* send(server, `/d/${ref}`, { token })).status, 404);
            assert.strictEqual(
              (yield* api(server, `/api/drafts/${ref}/sharing`, { token })).status,
              404,
            );
            assert.strictEqual(
              (yield* api(server, "/api/uploads", { token, json: { workspace, html: HTML_DOC } }))
                .status,
              403,
            );
            assert.isTrue(
              (yield* mcp(server, token, "pressbed_read_text", { ref })).body["result"].isError,
            );
          }
          for (const path of ["/api/admin/snapshot/export", "/api/audit"]) {
            assert.strictEqual((yield* api(server, path, { token: operator.token })).status, 403);
          }
          assert.strictEqual(
            (yield* api(server, "/api/api-keys", {
              token: operator.token,
              json: { scope: "worker" },
            })).status,
            403,
          );
          const collab = yield* credentials(server, idp, { sub: "editor", groups: ["editors"] });
          const shared = draftOf(
            yield* upload(server, { html: HTML_DOC, workspace: "team", visibility: "workspace" }),
          );
          assert.strictEqual((yield* send(server, `/d/${shared}`, collab.browser)).status, 200);
          assert.strictEqual((yield* send(server, `/d/${shared}`, first.browser)).status, 404);
          assert.strictEqual(
            (yield* api(server, `/api/drafts/${ref}/sharing`, {
              token: first.token,
              json: { visibility: "link" },
            })).status,
            422,
          );
          assert.strictEqual(
            (yield* api(server, "/api/uploads", {
              token: first.token,
              json: { visibility: "authenticated", html: HTML_DOC },
            })).status,
            422,
          );
        }),
      ),
  );

  it.effect("protects artifact documents, file bodies and blob commits across accounts", () =>
    withPersonal((server, idp) =>
      Effect.gen(function* () {
        const { token } = yield* credentials(server, idp, PERSONAL);
        const other = yield* credentials(server, idp, OPERATOR);
        const made = yield* api(server, "/api/a", { token, json: { title: "Notes" } });
        assert.strictEqual(made.status, 200);
        assert.strictEqual(made.body["artifact"].visibility, "private");
        const path = `/api/a/${made.body["artifact"].id}/d/notes/test`;
        assert.strictEqual(
          (yield* api(server, path, { token, method: "PUT", json: { example: 1 } })).status,
          200,
        );
        assert.strictEqual((yield* api(server, path, { token })).status, 200);
        assert.strictEqual((yield* api(server, path, { token: other.token })).status, 404);
        const data = Buffer.from("example content");
        const sha256 = createHash("sha256").update(data).digest("hex");
        assert.strictEqual(
          (yield* api(server, `/api/blobs/${sha256}`, { token, bytes: data, method: "PUT" }))
            .status,
          200,
        );
        const commit = (key: string) =>
          api(server, "/api/files", { token: key, json: { sha256, filename: "sample.txt" } });
        const file = yield* commit(token);
        assert.strictEqual(file.status, 201);
        const raw = `/f/${file.body["draft"].draftId}/raw`;
        assert.strictEqual((yield* send(server, raw, { token })).text, "example content");
        assert.strictEqual((yield* send(server, raw, { token: other.token })).status, 404);
        assert.strictEqual((yield* commit(other.token)).status, 409);
        const site = (key: string) =>
          api(server, "/api/sites", {
            token: key,
            json: { files: [{ path: "index.html", sha256 }] },
          });
        assert.strictEqual((yield* site(other.token)).status, 409);
        const published = yield* site(token);
        assert.strictEqual(published.status, 201);
        assert.strictEqual(published.body["draft"].visibility, "private");
        assert.isUndefined(published.body["siteUrl"]);
        const check = yield* api(server, "/api/blobs/check", {
          token: other.token,
          json: { blobs: [{ sha256, sizeBytes: data.length }] },
        });
        assert.deepStrictEqual(check.body["missing"], [sha256]);
      }),
    ),
  );

  it.effect(
    "ends delegated access on provider logout without revoking the bound account's own key",
    () =>
      withPersonal((server, idp) =>
        Effect.gen(function* () {
          const writer = yield* credentials(server, idp, STATIC);
          const member = yield* credentials(server, idp, SECOND);
          const logout = (sub: string) =>
            text(server, "/auth/oidc/backchannel-logout", {
              method: "POST",
              ...form({ logout_token: idp.logoutToken({ sub }) }),
            });
          for (const sub of [STATIC.sub, SECOND.sub]) {
            idp.accessTokens.set(sub, delegated(idp, sub));
            assert.strictEqual((yield* mcp(server, sub, "list_drafts")).status, 200);
            assert.strictEqual((yield* logout(sub)).status, 200);
            assert.strictEqual((yield* mcp(server, sub, "list_drafts")).status, 401);
          }
          assert.strictEqual((yield* api(server, "/api/me", { token: writer.token })).status, 200);
          assert.strictEqual((yield* api(server, "/api/me", writer.browser)).status, 401);
          assert.strictEqual((yield* api(server, "/api/me", { token: member.token })).status, 401);
          assert.strictEqual((yield* api(server, "/api/me", member.browser)).status, 401);
          yield* login(server, idp, SECOND);
          assert.strictEqual((yield* mcp(server, SECOND.sub, "list_drafts")).status, 401);
          assert.strictEqual((yield* api(server, "/api/me", { token: member.token })).status, 401);
        }),
      ),
  );
  it.effect(
    "requires a verified subject, exact group and current grant throughout the credential lifetime",
    () =>
      withPersonal((server, idp, save) =>
        Effect.gen(function* () {
          for (const change of [
            { sub: "unlisted" },
            { groups: ["Members"] },
            { email_verified: false },
          ]) {
            assert.strictEqual(
              (yield* attempt(server, idp, { ...SECOND, ...change })).done.status,
              403,
            );
          }
          const { token, browser } = yield* credentials(server, idp, PERSONAL);
          const ref = draftOf(
            yield* api(server, "/api/uploads", { token, json: { html: HTML_DOC } }),
          );
          const call = () => mcp(server, token, "pressbed_list_drafts");
          assert.strictEqual((yield* call()).status, 200);
          save([PERSONAL.sub], "first", -1);
          assert.strictEqual((yield* call()).status, 401);
          save([]);
          assert.strictEqual((yield* api(server, "/api/me", browser)).status, 401);
          assert.strictEqual((yield* api(server, "/api/me", { token })).status, 401);
          assert.strictEqual((yield* attempt(server, idp, PERSONAL)).done.status, 403);
          save([PERSONAL.sub], "second");
          assert.strictEqual((yield* call()).status, 401);
          const fresh = yield* credentials(server, idp, {
            ...PERSONAL,
            email: "changed@example.test",
          });
          assert.strictEqual((yield* send(server, `/d/${ref}`, fresh.browser)).status, 200);
          assert.strictEqual((yield* api(server, "/api/me", browser)).status, 401);
          assert.strictEqual((yield* call()).status, 401);
        }),
      ),
  );
});
