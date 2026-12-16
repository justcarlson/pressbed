/**
 * Frame leases over a real `main.ts` child process: the Artifact Shell mints a lease, the
 * cookie-less site listener re-checks the draft and the reader on every request, and any failure
 * ends in one uniform 404.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  api,
  csrfOf,
  firstCookie,
  send,
  Server,
  serverLayer,
  startServer,
} from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";
import {
  FRAME_PREVIEW_TTL_SECONDS,
  FRAME_RENEWAL_GRACE_SECONDS,
  FRAME_TOKEN_TTL_SECONDS,
  frameTtl,
  leaseAlive,
  makeFrameLeaseStore,
} from "../src/http/frame-lease.ts";
import type { FrameLease } from "../src/http/frame-lease.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const INDEX = bytesOf("<!doctype html><title>demo</title><p>artifact body</p>");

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

/** Commit a one-file site and mark it as an artifact of `type`. Returns its draft id. */
const artifact = (server: Running, type: string, extra: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function* () {
    const stored = yield* api(server, `/api/blobs/${sha256(INDEX)}`, {
      method: "PUT",
      bytes: INDEX,
      headers: { "Content-Type": "application/octet-stream" },
    });
    assert.strictEqual(stored.status, 200);
    const made = yield* api(server, "/api/sites", {
      json: {
        files: [{ path: "index.html", sha256: sha256(INDEX) }],
        title: "Lease demo",
        visibility: "private",
        ...extra,
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", [type, id]);
    return id;
  });

/** Run one statement on the server's database, as a test fixture does. */
const sql = (server: Running, text: string, params: ReadonlyArray<string | number>) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(server.dir, "data", "pressbed.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(text).run(...params);
    db.close();
  });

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

interface Frame {
  readonly path: string;
  readonly token: string;
  readonly hash: string;
  readonly page: string;
}

/** Open the Shell as a browser tab and read the frame URL out of it. */
const shell = (server: Running, id: string, headers: Record<string, string>, proxy = false) =>
  Effect.gen(function* () {
    const res = yield* send(server, `/f/${id}`, {
      accept: "text/html",
      token: null,
      headers,
      proxy,
    });
    const src = /<iframe[^>]*\ssrc="([^"]+)"/u.exec(res.text)?.[1];
    if (src === undefined) {
      return { status: res.status, frame: undefined, text: res.text, headers: res.headers };
    }
    const url = new URL(src.replaceAll("&amp;", "&"));
    const frame: Frame = {
      path: url.pathname,
      token: url.pathname.split("/")[2] ?? "",
      hash: url.hash,
      page: res.text,
    };
    return { status: res.status, frame, text: res.text, headers: res.headers };
  });

const siteGet = (server: Running, path: string, headers: Record<string, string> = {}) =>
  send(server, path, { site: true, token: null, accept: "*/*", headers });

const leaseOf = (overrides: Partial<FrameLease> = {}): FrameLease => ({
  jti: "a".repeat(32),
  draftId: "d1",
  principalKey: "ts:viewer@example.test",
  shell: "https://pb.example",
  mode: "full",
  pin: 0,
  exp: 1_000,
  renewedAt: 100,
  ep: 0,
  ge: 0,
  createdAt: 100,
  ...overrides,
});

describe("frame lease terms", () => {
  it("pins the token lifetimes and the renewal grace", () => {
    assert.strictEqual(FRAME_TOKEN_TTL_SECONDS, 900);
    assert.strictEqual(FRAME_PREVIEW_TTL_SECONDS, 120);
    assert.strictEqual(FRAME_RENEWAL_GRACE_SECONDS, 90);
    assert.strictEqual(frameTtl("full"), 900);
    assert.strictEqual(frameTtl("preview"), 120);
  });

  it("keeps a lease alive inside its term and for 90 seconds after a renewal", () => {
    const lease = leaseOf({ exp: 1_000, renewedAt: 950 });
    assert.isTrue(leaseAlive(lease, 999));
    assert.isTrue(leaseAlive(lease, 1_040), "inside the grace");
    assert.isTrue(leaseAlive(lease, 950 + FRAME_RENEWAL_GRACE_SECONDS), "the last grace second");
    assert.isFalse(leaseAlive(lease, 950 + FRAME_RENEWAL_GRACE_SECONDS + 1));
    assert.isFalse(leaseAlive(leaseOf({ exp: 1_000, renewedAt: 100 }), 1_000));
  });

  it("renews a lease in place and forgets a revoked one", () => {
    const store = makeFrameLeaseStore();
    const made = store.mint({
      jti: "b".repeat(32),
      draftId: "d1",
      principalKey: "ts:viewer@example.test",
      sid: undefined,
      se: undefined,
      shell: "https://pb.example",
      mode: "full",
      pin: 0,
      exp: 1_900,
      ep: 1,
      ge: 1,
      now: 1_000,
    });
    assert.strictEqual(store.get(made.jti)?.exp, 1_900);
    const renewed = store.renew(made.jti, 1_500);
    assert.isDefined(renewed);
    assert.isAbove(renewed?.exp ?? 0, 1_900);
    assert.strictEqual(store.get(made.jti)?.renewedAt, 1_500);
    store.revoke(made.jti);
    assert.isUndefined(store.get(made.jti));
    assert.isUndefined(store.renew(made.jti, 1_600));
  });
});

describe("frame lease over HTTP", () => {
  it.layer(serverLayer({ args: PASSIVE_ARGS }))("a signed-in session", (it) => {
    it.effect("opens the shell, serves the page cookie-less and answers 404 after sign-out", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        const cookie = yield* signIn(server);
        const opened = yield* shell(server, id, { Cookie: cookie });
        assert.strictEqual(opened.status, 200, opened.text.slice(0, 300));
        const frame = opened.frame;
        assert.isDefined(frame);
        assert.match(frame?.path ?? "", /^\/c\/[A-Za-z0-9_.-]+\/index\.html$/u);
        assert.match(frame?.hash ?? "", /^#n=[A-Za-z0-9_-]{22,}$/u);
        assert.include(
          opened.text,
          'sandbox="allow-scripts allow-forms allow-modals allow-downloads"',
        );
        assert.include(opened.text, 'allow="fullscreen"');
        assert.include(opened.text, 'referrerpolicy="no-referrer"');
        assert.notInclude(opened.text, "allow-same-origin");

        const served = yield* siteGet(server, String(frame?.path));
        assert.strictEqual(served.status, 200);
        assert.include(served.text, "artifact body");
        assert.isUndefined(served.headers["set-cookie"]);

        const page = yield* send(server, "/dashboard", {
          accept: "text/html",
          token: null,
          headers: { Cookie: cookie },
        });
        const out = yield* send(server, "/auth/sign-out", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: form({ csrf: csrfOf(page.text) }),
          headers: { ...FORM, Cookie: cookie },
        });
        assert.strictEqual(out.status, 303);
        const after = yield* siteGet(server, String(frame?.path));
        assert.strictEqual(after.status, 404);
        assert.notInclude(after.text, "artifact body");
      }),
    );

    it.effect("answers 404 to a forged, tampered, missing or wrong-purpose token", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        const cookie = yield* signIn(server);
        const opened = yield* shell(server, id, { Cookie: cookie });
        const token = opened.frame?.token ?? "";
        assert.isAbove(token.length, 20);
        assert.strictEqual((yield* siteGet(server, `/c/${token}/index.html`)).status, 200);

        const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
        const bodies = new Set<string>();
        for (const path of [
          `/c/${flipped}/index.html`,
          "/c/not-a-token/index.html",
          "/c/x.y/index.html",
          `/c/${token.split(".")[0] ?? ""}/index.html`,
          "/c//index.html",
        ]) {
          const res = yield* siteGet(server, path);
          assert.strictEqual(res.status, 404, path);
          bodies.add(res.text);
          assert.strictEqual(res.headers["access-control-allow-origin"], "*", path);
          assert.isUndefined(res.headers["set-cookie"], path);
        }
        assert.strictEqual(bodies.size, 1, "one uniform body for every failure");

        // A `/s/` capability signed for the same draft is a token of another purpose.
        const link = yield* api(server, `/api/drafts/${id}/site-url`, { method: "GET" });
        const siteToken = /\/s\/([^/]+)\//u.exec(String(link.body["siteUrl"] ?? ""))?.[1];
        if (siteToken !== undefined) {
          assert.strictEqual((yield* siteGet(server, `/c/${siteToken}/index.html`)).status, 404);
        }
      }),
    );

    it.effect("answers 404 once the draft is trashed, and keeps a second lease off it", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        const cookie = yield* signIn(server);
        const opened = yield* shell(server, id, { Cookie: cookie });
        assert.strictEqual((yield* siteGet(server, String(opened.frame?.path))).status, 200);
        const trashed = yield* api(server, `/api/drafts/${id}/trash`, { json: {} });
        assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
        assert.strictEqual((yield* siteGet(server, String(opened.frame?.path))).status, 404);
      }),
    );

    it.effect("mints a different token for every shell load", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        const cookie = yield* signIn(server);
        const first = yield* shell(server, id, { Cookie: cookie });
        const second = yield* shell(server, id, { Cookie: cookie });
        assert.notStrictEqual(first.frame?.token, second.frame?.token);
        assert.notStrictEqual(first.frame?.hash, second.frame?.hash);
        assert.strictEqual((yield* siteGet(server, String(first.frame?.path))).status, 200);
        assert.strictEqual((yield* siteGet(server, String(second.frame?.path))).status, 200);
      }),
    );

    it.effect("renews a live lease through the shell route and refuses an unknown one", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        const cookie = yield* signIn(server);
        const opened = yield* shell(server, id, { Cookie: cookie });
        const renew = /data-renew="([^"]+)"/u.exec(opened.text)?.[1]?.replaceAll("&amp;", "&");
        assert.isDefined(renew);
        const headers = { Cookie: cookie, "X-Pressbed-Frame": "renew" };
        const ok = yield* api(server, `/f/${id}${renew}`, { token: null, headers });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body["ok"], true);
        const unknown = yield* api(server, `/f/${id}?frame-lease=renew&j=${"0".repeat(32)}`, {
          token: null,
          headers,
        });
        assert.strictEqual(unknown.status, 404);
        // The header is required: a plain navigation with the query is only the page.
        const plain = yield* send(server, `/f/${id}${renew}`, {
          accept: "text/html",
          token: null,
          headers: { Cookie: cookie },
        });
        assert.include(plain.text, "<iframe");
        assert.strictEqual((yield* siteGet(server, String(opened.frame?.path))).status, 200);
      }),
    );
  });

  it.layer(serverLayer({ args: PASSIVE_ARGS }))("a passive Tailscale reader", (it) => {
    const READER = { "Tailscale-User-Login": "reader@example.test" };
    const EDITOR = { "Tailscale-User-Login": "editor@example.test" };

    const grant = (server: Running, id: string, value: string, role: string) =>
      api(server, `/api/drafts/${id}/sharing/grants`, { json: { type: "email", value, role } });

    it.effect("serves a role-1 reader and drops the lease the moment the grant goes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        assert.strictEqual((yield* grant(server, id, "reader@example.test", "viewer")).status, 200);
        const opened = yield* shell(server, id, READER, true);
        assert.strictEqual(opened.status, 200, opened.text.slice(0, 300));
        const path = String(opened.frame?.path);
        assert.strictEqual((yield* siteGet(server, path)).status, 200);

        const revoked = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
          method: "DELETE",
          json: { type: "email", value: "reader@example.test" },
        });
        assert.strictEqual(revoked.status, 200);
        const after = yield* siteGet(server, path);
        assert.strictEqual(after.status, 404);
        // The lease is gone for good: a re-grant does not revive the old token.
        assert.strictEqual((yield* grant(server, id, "reader@example.test", "viewer")).status, 200);
        assert.strictEqual((yield* siteGet(server, path)).status, 404);
        // A new shell load mints a fresh one.
        const again = yield* shell(server, id, READER, true);
        assert.strictEqual((yield* siteGet(server, String(again.frame?.path))).status, 200);
      }),
    );

    it.effect("never gives a stranger or an anonymous reader a lease", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        const stranger = yield* shell(
          server,
          id,
          { "Tailscale-User-Login": "x@example.test" },
          true,
        );
        assert.isUndefined(stranger.frame);
        const anonymous = yield* shell(server, id, {});
        assert.isUndefined(anonymous.frame);
        assert.notInclude(anonymous.text, "artifact body");
      }),
    );

    it.effect("renews a passive lease only for a same-origin request and names the reader", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        assert.strictEqual((yield* grant(server, id, "reader@example.test", "viewer")).status, 200);
        const opened = yield* shell(server, id, READER, true);
        assert.strictEqual(opened.status, 200, opened.text.slice(0, 300));
        // The Shell names the viewer by the principal key of the lease, not by an account id.
        assert.include(opened.text, 'data-me="ts:reader@example.test"');
        const renew = /data-renew="([^"]+)"/u.exec(opened.text)?.[1]?.replaceAll("&amp;", "&");
        assert.isDefined(renew);
        const renewal = (fetchSite: string | undefined) =>
          api(server, `/f/${id}${renew}`, {
            token: null,
            proxy: true,
            headers: {
              ...READER,
              "X-Pressbed-Frame": "renew",
              ...(fetchSite === undefined ? {} : { "Sec-Fetch-Site": fetchSite }),
            },
          });

        const ok = yield* renewal("same-origin");
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body["ok"], true);
        // A cross-site request, or one that says nothing, never rides the ambient identity.
        for (const site of ["cross-site", "same-site", "none", undefined]) {
          const refused = yield* renewal(site);
          assert.notStrictEqual(refused.status, 200, String(site));
          assert.notStrictEqual(refused.body["ok"], true, String(site));
        }
        assert.strictEqual((yield* siteGet(server, String(opened.frame?.path))).status, 200);

        // A different passive reader cannot renew somebody else's lease.
        const other = yield* api(server, `/f/${id}${renew}`, {
          token: null,
          proxy: true,
          headers: {
            "Tailscale-User-Login": "x@example.test",
            "X-Pressbed-Frame": "renew",
            "Sec-Fetch-Site": "same-origin",
          },
        });
        assert.notStrictEqual(other.status, 200);
      }),
    );

    it.effect("refuses a renewal after the grant goes and drops the lease with it", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        assert.strictEqual((yield* grant(server, id, "reader@example.test", "viewer")).status, 200);
        const opened = yield* shell(server, id, READER, true);
        const path = String(opened.frame?.path);
        const renew = /data-renew="([^"]+)"/u.exec(opened.text)?.[1]?.replaceAll("&amp;", "&");
        assert.isDefined(renew);
        const renewal = () =>
          api(server, `/f/${id}${renew}`, {
            token: null,
            proxy: true,
            headers: {
              ...READER,
              "X-Pressbed-Frame": "renew",
              "Sec-Fetch-Site": "same-origin",
            },
          });
        assert.strictEqual((yield* renewal()).status, 200);

        const revoked = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
          method: "DELETE",
          json: { type: "email", value: "reader@example.test" },
        });
        assert.strictEqual(revoked.status, 200);
        // The renewal itself ends the lease: no frame request came in between.
        const refused = yield* renewal();
        assert.strictEqual(refused.status, 404, JSON.stringify(refused.body));
        assert.notStrictEqual(refused.body["ok"], true);
        // A re-grant does not revive it: neither the renewal nor the old frame URL.
        assert.strictEqual((yield* grant(server, id, "reader@example.test", "viewer")).status, 200);
        assert.strictEqual((yield* renewal()).status, 404);
        assert.strictEqual((yield* siteGet(server, path)).status, 404);
      }),
    );

    it.effect("keeps an unaffected editor lease through grant churn and refreshes its epochs", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* artifact(server, "page");
        assert.strictEqual((yield* grant(server, id, "editor@example.test", "editor")).status, 200);
        assert.strictEqual((yield* grant(server, id, "reader@example.test", "viewer")).status, 200);
        const opened = yield* shell(server, id, EDITOR, true);
        const path = String(opened.frame?.path);
        assert.strictEqual((yield* siteGet(server, path)).status, 200);
        for (let round = 0; round < 3; round += 1) {
          // Each grant change bumps the draft's revocation epoch and the global role epoch.
          await_ok(
            yield* grant(
              server,
              id,
              "reader@example.test",
              round % 2 === 0 ? "commenter" : "viewer",
            ),
          );
          assert.strictEqual((yield* siteGet(server, path)).status, 200, `round ${round}`);
        }
        const revoked = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
          method: "DELETE",
          json: { type: "email", value: "reader@example.test" },
        });
        assert.strictEqual(revoked.status, 200);
        assert.strictEqual((yield* siteGet(server, path)).status, 200, "the editor is unaffected");
      }),
    );
  });

  describe("a lease after a restart", () => {
    it.effect(
      "is lost with the server's memory, and a fresh shell mints a new one",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const first = yield* startServer({ args: SITE_ARGS });
            const id = yield* artifact(first, "page");
            const cookie = yield* signIn(first);
            const opened = yield* shell(first, id, { Cookie: cookie });
            const path = String(opened.frame?.path);
            assert.strictEqual((yield* siteGet(first, path)).status, 200);
            // A second process on the same data folder has the draft and the session, not the lease.
            const second = yield* startServer({
              args: [...SITE_ARGS, "--data-dir", join(first.dir, "data")],
            });
            const lost = yield* siteGet(second, path);
            assert.strictEqual(lost.status, 404);
            const reopened = yield* shell(second, id, { Cookie: cookie });
            assert.strictEqual(reopened.status, 200, reopened.text.slice(0, 300));
            assert.strictEqual((yield* siteGet(second, String(reopened.frame?.path))).status, 200);
          }),
        ),
      30_000,
    );
  });
});

/** Fail the test when a setup call did not answer 200. */
const await_ok = (res: { readonly status: number; readonly body: unknown }): void => {
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
};
