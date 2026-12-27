/* oxlint-disable typescript/no-explicit-any -- the tests read many JSON shapes */
/* oxlint-disable executor/no-json-parse, executor/no-try-catch-or-throw, executor/no-error-constructor -- the reply readers and the browser rig are a test edge: a wrong shape or a missing frame is a plain failure here */
/**
 * W12B Suite 2: the sandbox and the sign-in rules, over a real server.
 *
 * Eleven scenarios (E10, E11, E14 to E20, E24, E29) and three proofs (PROOF-REVOKE, PROOF-CSP,
 * PROOF-CHATS). The first group shares the one world of the harness. The second group needs the
 * site listener, a passive Tailscale viewer and an OpenID Connect instance admin, so it starts its
 * own server. Every address is loopback and every account is `@example.test`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import type { Scope } from "effect";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CLIENT_ID, CLIENT_SECRET, FakeIdp } from "../../../core/test/support/fake-idp.ts";
import { csrfOf, MAIN, startServer } from "../support/blackbox.ts";
import type { StartError } from "../support/blackbox.ts";
import { tempDir } from "../support/harness.ts";
import {
  api,
  asWho,
  createArtifactViaApi,
  e2eApi,
  e2eSend,
  grantRole,
  launchBrowser,
  openSignedInContext,
  readDocViaApi,
  send,
  TOKEN,
  World,
  worldLayer,
  writeDocViaApi,
} from "./support/harness.ts";
import type { E2eWorld, Req, Res, Role, Session, Who } from "./support/harness.ts";

const RUN = Date.now().toString(36);

// --- Shared helpers -------------------------------------------------------------------------

const commit = (
  world: E2eWorld,
  ref: string,
  files: Readonly<Record<string, unknown>>,
  who: Who = "owner",
) =>
  Effect.gen(function* () {
    const versions = yield* e2eApi(world, who, `/api/a/${ref}/v`);
    const head = versions.body["head"];
    const done = yield* e2eApi(world, who, `/api/a/${ref}/v`, {
      json: typeof head === "number" && head > 0 ? { base: head, files } : { files },
    });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    return done.body["version"] as any;
  });

/** An artifact of `type` with `files` committed. */
const makeArtifact = (
  world: E2eWorld,
  type: string,
  files: Readonly<Record<string, unknown>>,
  title = `S2 ${type} ${RUN}`,
) =>
  Effect.gen(function* () {
    const id = yield* createArtifactViaApi(world, { title, type });
    yield* commit(world, id, files);
    return id;
  });

const accountOf = (world: E2eWorld, who: Who) =>
  Effect.gen(function* () {
    const me = yield* e2eApi(world, who, "/api/me");
    assert.strictEqual(me.status, 200, JSON.stringify(me.body));
    return String(me.body["accountId"]);
  });

const until = (predicate: () => boolean, ms: number) =>
  Effect.promise(async () => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return predicate();
  });

// --- The site world ---------------------------------------------------------------------------

const PASSIVE = "passive@example.test";

interface SiteWorld extends E2eWorld {
  /** An OpenID Connect account that the policy makes an instance admin. */
  readonly admin: Session;
  /** `http://127.0.0.1:<site port>`. */
  readonly site: string;
}

/** Who sends: a role, a key, nobody, the policy admin, or a passive Tailscale identity. */
type Actor = Who | "admin" | "passive";

const SITE_POLICY = JSON.stringify({
  legacy_workspace: "owner",
  default_workspace: "team",
  rules: [
    {
      match: { email: "admin@example.test" },
      instance_role: "admin",
      workspaces: { team: "admin" },
    },
    { match: { group: "outsiders" } },
  ],
});

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

const html = (server: SiteWorld["server"], path: string, extra: Req = {}) =>
  send(server, path, { accept: "text/html", token: null, ...extra });

const sessionPair = (res: Res): string =>
  (res.headers["set-cookie"] ?? "")
    .split(/, (?=[A-Za-z_-]+=)/u)
    .map((line) => line.split(";")[0] ?? "")
    .find((item) => item.startsWith("pressbed_session=") && item.length > 17) ?? "";

const csrfFor = (server: SiteWorld["server"], cookie: string) =>
  Effect.map(html(server, "/dashboard", { headers: { Cookie: cookie } }), (page) =>
    csrfOf(page.text),
  );

const signInOwner = (server: SiteWorld["server"]) =>
  Effect.gen(function* () {
    const page = yield* html(server, "/dashboard");
    const res = yield* html(server, "/auth/sign-in", {
      method: "POST",
      body: new URLSearchParams({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: TOKEN,
      }).toString(),
      headers: { ...FORM, Cookie: (page.headers["set-cookie"] ?? "").split(";")[0] ?? "" },
    });
    assert.strictEqual(res.status, 303, res.text);
    return sessionPair(res);
  });

const signInOidc = (server: SiteWorld["server"], idp: FakeIdp, name: string) =>
  Effect.gen(function* () {
    idp.claims = {
      sub: `s2-${name}`,
      email: `${name}@example.test`,
      email_verified: true,
      name: `S2 ${name}`,
      groups: ["outsiders"],
    };
    const start = yield* html(server, "/auth/oidc/start?next=/dashboard");
    assert.strictEqual(start.status, 302, start.text);
    const flow = (start.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    const hop = yield* Effect.promise(() =>
      idp.command({ op: "authorize", url: start.headers["location"] }),
    );
    const callback = new URL(String(hop["location"]));
    const done = yield* html(server, callback.pathname + callback.search, {
      headers: { Cookie: flow },
    });
    assert.strictEqual(done.status, 303, done.text);
    return /pressbed_session=[^;,\s]+/u.exec(done.headers["set-cookie"] ?? "")?.[0] ?? "";
  });

const sessionFor = (server: SiteWorld["server"], role: Role, cookie: string) =>
  Effect.gen(function* () {
    assert.isAbove(cookie.length, 20, `no session for ${role}`);
    return { role, email: `${role}@example.test`, cookie, csrf: yield* csrfFor(server, cookie) };
  });

const keyFor = (server: SiteWorld["server"], scope: string) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", { json: { name: `s2-${scope}`, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["token"]);
  });

const createSiteWorld: Effect.Effect<SiteWorld, StartError, Scope.Scope> = Effect.gen(function* () {
  const idp = yield* Effect.acquireRelease(
    Effect.promise(() => FakeIdp.start()),
    (started) => Effect.promise(() => started.close()),
  );
  const server = yield* startServer({
    files: {
      "policy.json": SITE_POLICY,
      "session-secret": "s2-session-secret-for-tests-only",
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
      "--site-host",
      "127.0.0.1",
      "--site-port",
      "{sitePort}",
      "--site-base-url",
      "http://127.0.0.1:{sitePort}",
      "--trust-tailscale-identity",
      "--tailscale-viewer",
    ],
  });
  const home = yield* tempDir;
  const work = yield* tempDir;
  const owner = yield* sessionFor(server, "owner", yield* signInOwner(server));
  const others: Array<Session> = [];
  for (const role of ["editor", "commenter", "viewer", "stranger"] as const) {
    others.push(yield* sessionFor(server, role, yield* signInOidc(server, idp, role)));
  }
  const adminSession = yield* sessionFor(server, "owner", yield* signInOidc(server, idp, "admin"));
  const sessions = Object.fromEntries(
    [owner, ...others].map((session) => [session.role, session]),
  ) as Record<Role, Session>;
  const keys = {
    ro: yield* keyFor(server, "ro"),
    rw: yield* keyFor(server, "rw"),
    node: yield* keyFor(server, "node"),
  };
  const site = `http://127.0.0.1:${server.sitePort}`;
  // The site listener binds a moment after the banner.
  for (let tries = 0; tries < 100; tries += 1) {
    const probe = yield* send(server, "/_/rt.js", { site: true, token: null, accept: "*/*" });
    if (probe.status === 200) break;
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 100)));
  }
  return {
    server,
    idp,
    origin: `http://127.0.0.1:${server.port}`,
    sessions,
    keys,
    home,
    work,
    admin: { ...adminSession, email: "admin@example.test" },
    site,
  };
});

class SiteWorldService extends Context.Service<SiteWorldService, SiteWorld>()(
  "pressbed/e2e/SiteWorld",
) {}

const siteWorldLayer: Layer.Layer<SiteWorldService, StartError> = Layer.effect(
  SiteWorldService,
  createSiteWorld,
);

/** The request as `actor` sends it. */
const actorReq = (world: SiteWorld, actor: Actor, req: Req = {}): Req => {
  if (actor === "admin") {
    return {
      ...req,
      token: null,
      headers: {
        Cookie: world.admin.cookie,
        "X-CSRF-Token": world.admin.csrf,
        "X-Pressbed": "1",
        "Sec-Fetch-Site": "same-origin",
        Origin: world.origin,
        ...req.headers,
      },
    };
  }
  if (actor === "passive") {
    return {
      ...req,
      token: null,
      proxy: true,
      headers: { "Tailscale-User-Login": PASSIVE, "Sec-Fetch-Site": "same-origin", ...req.headers },
    };
  }
  return asWho(world, actor, req);
};

const sApi = (world: SiteWorld, actor: Actor, path: string, req: Req = {}) =>
  api(world.server, path, actorReq(world, actor, req));

const sSend = (world: SiteWorld, actor: Actor, path: string, req: Req = {}) =>
  send(world.server, path, actorReq(world, actor, req));

/** One request to the site listener. */
const siteSend = (world: SiteWorld, path: string, req: Req = {}) =>
  send(world.server, path, { site: true, token: null, accept: "*/*", ...req });

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/**
 * A typed artifact with files outside `project/`. The artifact API lets a typed artifact write
 * `project/` only, so this publishes a site and marks it as an artifact of `type`, which is how
 * an older typed artifact reached the server. It gives the typed policy a file to guard.
 */
const legacyArtifact = (world: SiteWorld, type: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const encoded = Object.entries(files).map(([path, text]) => ({
      path,
      data: new TextEncoder().encode(text),
    }));
    for (const { data } of encoded) {
      const stored = yield* api(world.server, `/api/blobs/${sha256(data)}`, {
        method: "PUT",
        bytes: data,
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.strictEqual(stored.status, 200);
    }
    const made = yield* api(world.server, "/api/sites", {
      json: {
        files: encoded.map(({ path, data }) => ({ path, sha256: sha256(data) })),
        title: `S2 legacy ${type} ${RUN}`,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* Effect.sync(() => {
      const db = new DatabaseSync(join(world.server.dir, "data", "pressbed.db"));
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE drafts SET artifact_type = ? WHERE draft_id = ?").run(type, id);
      db.close();
    });
    return id;
  });

const grantEmail = (world: SiteWorld, ref: string, email: string, role: string) =>
  Effect.gen(function* () {
    const granted = yield* e2eApi(world, "owner", `/api/drafts/${ref}/sharing/grants`, {
      json: { type: "email", value: email, role },
    });
    assert.strictEqual(granted.status, 200, JSON.stringify(granted.body));
  });

const revokeEmail = (world: SiteWorld, ref: string, email: string) =>
  e2eApi(world, "owner", `/api/drafts/${ref}/sharing/grants`, {
    method: "DELETE",
    json: { type: "email", value: email },
  });

/** The Cookie of a signed-in role, for a GET. */
const cookieOf = (world: SiteWorld, who: Role | "admin") => ({
  Cookie: who === "admin" ? world.admin.cookie : world.sessions[who].cookie,
});

/** The shell page of an artifact for `actor`. */
const openShell = (world: SiteWorld, actor: Role | "admin" | "passive", ref: string) =>
  send(
    world.server,
    `/f/${ref}`,
    actor === "passive"
      ? actorReq(world, "passive", { accept: "text/html" })
      : { token: null, accept: "text/html", headers: cookieOf(world, actor) },
  );

interface Frame {
  readonly src: string;
  readonly origin: string;
  readonly path: string;
  readonly token: string;
  readonly hash: string;
  readonly renew: string;
  readonly jti: string;
}

/** The frame that a shell page embeds, or `undefined` when it embeds none. */
const frameOf = (page: string): Frame | undefined => {
  const raw = /<iframe[^>]*\ssrc="([^"]+)"/u.exec(page)?.[1];
  if (raw === undefined) return undefined;
  const src = raw.replaceAll("&amp;", "&");
  const url = new URL(src);
  const renew = (/data-renew="([^"]+)"/u.exec(page)?.[1] ?? "").replaceAll("&amp;", "&");
  return {
    src,
    origin: url.origin,
    path: url.pathname,
    token: /^\/c\/([^/]+)\//u.exec(url.pathname)?.[1] ?? "",
    hash: url.hash,
    renew,
    jti: new URLSearchParams(renew.replace(/^\?/u, "")).get("j") ?? "",
  };
};

const mustFrame = (page: Res): Frame => {
  assert.strictEqual(page.status, 200, page.text.slice(0, 300));
  const frame = frameOf(page.text);
  assert.isDefined(frame, "the shell embeds a frame");
  return frame as Frame;
};

/** Read one file of a frame from the site listener, as an iframe loads it. */
const frameFile = (world: SiteWorld, frame: Frame, file: string, req: Req = {}) =>
  siteSend(world, `/c/${frame.token}/${file}`, {
    headers: { "Sec-Fetch-Dest": "iframe", ...req.headers },
    ...(req.method === undefined ? {} : { method: req.method }),
  });

const renewLease = (
  world: SiteWorld,
  actor: Role | "admin" | "passive",
  ref: string,
  frame: Frame,
) =>
  send(
    world.server,
    `/f/${ref}${frame.renew}`,
    actor === "passive"
      ? actorReq(world, "passive", { headers: { "X-Pressbed-Frame": "renew" } })
      : { token: null, headers: { ...cookieOf(world, actor), "X-Pressbed-Frame": "renew" } },
  );

interface Stream {
  readonly status: number;
  readonly text: () => string;
  readonly ended: () => boolean;
  readonly close: () => void;
}

/** One server-sent event stream. It closes with the scope. */
const openStream = (world: SiteWorld, path: string, headers: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<Stream>((resolve) => {
          const outgoing = httpRequest(
            {
              host: "127.0.0.1",
              port: world.server.port,
              path,
              headers: { Accept: "text/event-stream", ...headers },
            },
            (incoming) => {
              let text = "";
              let done = false;
              incoming.setEncoding("utf8");
              incoming.on("data", (chunk: string) => {
                text += chunk;
              });
              incoming.on("end", () => {
                done = true;
              });
              incoming.on("close", () => {
                done = true;
              });
              resolve({
                status: incoming.statusCode ?? 0,
                text: () => text,
                ended: () => done,
                close: () => outgoing.destroy(),
              });
            },
          );
          outgoing.on("error", () => undefined);
          outgoing.end();
        }),
    ),
    (stream) => Effect.sync(() => stream.close()),
  );

const COMMON_FRAME_HEADERS = (res: Res) => {
  assert.strictEqual(res.headers["access-control-allow-origin"], "*");
  assert.strictEqual(res.headers["cross-origin-resource-policy"], "cross-origin");
  assert.strictEqual(res.headers["referrer-policy"], "no-referrer");
  assert.strictEqual(res.headers["x-content-type-options"], "nosniff");
  assert.isUndefined(res.headers["set-cookie"]);
  assert.isUndefined(res.headers["x-frame-options"]);
};

type Ctx = Effect.Success<ReturnType<typeof openSignedInContext>>;
type Pg = Awaited<ReturnType<Ctx["newPage"]>>;

/** The sandboxed content frame of a shell page, once the shell has set it. */
const siteFrame = async (page: Pg, site: string) => {
  for (let tries = 0; tries < 150; tries += 1) {
    const frame = page.frames().find((item) => item.url().startsWith(`${site}/c/`));
    if (frame !== undefined) return frame;
    await page.waitForTimeout(100);
  }
  throw new Error("the shell never set a content frame");
};

/** Open a shell page, wait for its frame, and read whether any hostile markup ran in it. */
const loadFramed = async (context: Ctx, world: SiteWorld, id: string) => {
  const page = await context.newPage();
  const messages: Array<string> = [];
  page.on("console", (message) => messages.push(message.text()));
  await page.goto(`${world.origin}/f/${id}`);
  const frame = await siteFrame(page, world.site);
  await frame.waitForLoadState("load");
  await page.waitForTimeout(800);
  const seen = await frame.evaluate(() => ({
    handler: document.body?.dataset["ran"] ?? null,
    script: document.body?.dataset["inline"] ?? null,
  }));
  return { seen, messages };
};

/** Open one content file as a page of its own and read what ran in it. */
const loadInert = async (context: Ctx, url: string) => {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(800);
  return page.evaluate(() => ({
    handler: document.body?.dataset["ran"] ?? null,
    script: document.body?.dataset["inline"] ?? null,
    runtime: "pressbed" in window,
  }));
};

/** What a frame may reach: the shell, cookies and stored state. Each read names its failure. */
const probeIsolation = (frame: Awaited<ReturnType<typeof siteFrame>>) =>
  frame.evaluate(() => {
    const probe = (read: () => unknown) => {
      try {
        read();
        return "reachable";
      } catch (error) {
        return (error as Error).name;
      }
    };
    return {
      parent: probe(() => window.parent.document.title),
      cookie: probe(() => document.cookie),
      storage: probe(() => window.localStorage.length),
    };
  });

/** Run the page's own bridge probe, then send the bridge hostile messages and ask it again. */
const driveBridge = async (context: Ctx, world: SiteWorld, id: string) => {
  const page = await context.newPage();
  await page.goto(`${world.origin}/f/${id}`);
  const frame = await siteFrame(page, world.site);
  await frame.waitForFunction(() => document.body?.dataset["result"] !== undefined, null, {
    timeout: 30_000,
  });
  const result = JSON.parse(await frame.evaluate(() => document.body.dataset["result"] ?? "{}"));
  // A hostile message from the shell page itself is not the shell's reply.
  await page.evaluate(() => {
    window.postMessage({ type: "pressbed:hello", nonce: "A".repeat(22) }, "*");
  });
  // A port offer from the frame to itself is not the parent's either.
  await frame.evaluate(() => {
    window.postMessage({ type: "pressbed:port" }, "*");
  });
  const again = await frame.evaluate(() => (window as any).pressbed.use("user").me());
  const isolation = await probeIsolation(frame);
  return { result, again, isolation };
};

describe("e2e suite 2: sandbox and sign-in", () => {
  // ---------------------------------------------------------------------------------------------
  // The shared world: API rules only.
  // ---------------------------------------------------------------------------------------------
  it.layer(worldLayer, { timeout: 180_000 })("one world", (it) => {
    it.effect(
      "E10 keeps an artifact private by default and lets each grant open exactly its own rights",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>private</p>" });

          // Nobody but the owner sees it: a stranger is told it does not exist, an anonymous caller is
          // told to sign in.
          for (const who of ["stranger", "viewer", "commenter", "editor"] as const) {
            const read = yield* e2eApi(world, who, `/api/a/${id}`);
            assert.strictEqual(read.status, 404, `${who} ${JSON.stringify(read.body)}`);
            const file = yield* e2eApi(world, who, `/api/a/${id}/f/index.html`);
            assert.strictEqual(file.status, 404, who);
          }
          assert.strictEqual((yield* e2eApi(world, "anon", `/api/a/${id}`)).status, 401);
          const listed = yield* e2eApi(world, "stranger", "/api/a");
          assert.notInclude(JSON.stringify(listed.body), id);

          yield* grantRole(world, id, "viewer", "viewer");
          yield* grantRole(world, id, "commenter", "commenter");
          yield* grantRole(world, id, "editor", "editor");

          // Read: every grant reads. A stranger still cannot.
          for (const who of ["viewer", "commenter", "editor"] as const) {
            const read = yield* e2eApi(world, who, `/api/a/${id}`);
            assert.strictEqual(read.status, 200, who);
            assert.strictEqual(read.body["artifact"].role, who);
          }
          assert.strictEqual((yield* e2eApi(world, "stranger", `/api/a/${id}`)).status, 404);

          // Comment: commenter and editor yes, viewer no.
          const comment = (who: Role) =>
            e2eApi(world, who, `/api/a/${id}/comments`, { json: { text: `from ${who}` } });
          assert.strictEqual((yield* comment("viewer")).status, 403);
          assert.strictEqual((yield* comment("commenter")).status, 200);
          assert.strictEqual((yield* comment("editor")).status, 200);

          // Write: only the editor commits or renames. Owner-only changes stay with the owner.
          const commitAs = (who: Role, file: string) =>
            e2eApi(world, who, `/api/a/${id}/v`, {
              json: { base: 1, files: { [file]: `by ${who}` } },
            });
          assert.strictEqual((yield* commitAs("viewer", "v.txt")).status, 403);
          assert.strictEqual((yield* commitAs("commenter", "c.txt")).status, 403);
          const edited = yield* commitAs("editor", "e.txt");
          assert.strictEqual(edited.status, 200, JSON.stringify(edited.body));
          const rename = (who: Role, title: string) =>
            e2eApi(world, who, `/api/a/${id}`, { method: "PATCH", json: { title } });
          assert.strictEqual((yield* rename("viewer", "x")).status, 403);
          assert.strictEqual((yield* rename("commenter", "x")).status, 403);
          assert.strictEqual((yield* rename("editor", `renamed ${RUN}`)).status, 200);
          for (const who of ["viewer", "commenter", "editor"] as const) {
            const visibility = yield* e2eApi(world, who, `/api/a/${id}`, {
              method: "PATCH",
              json: { visibility: "workspace" },
            });
            assert.strictEqual(visibility.status, 403, `${who} cannot change visibility`);
            const removed = yield* e2eApi(world, who, `/api/a/${id}`, { method: "DELETE" });
            assert.strictEqual(removed.status, 403, `${who} cannot delete`);
          }

          // Revoke: the grant goes and the artifact hides again at once.
          const revoked = yield* e2eApi(world, "owner", `/api/drafts/${id}/sharing/grants`, {
            method: "DELETE",
            json: { type: "email", value: world.sessions.viewer.email },
          });
          assert.strictEqual(revoked.status, 200, JSON.stringify(revoked.body));
          assert.strictEqual((yield* e2eApi(world, "viewer", `/api/a/${id}`)).status, 404);
          assert.strictEqual(
            (yield* e2eApi(world, "viewer", `/api/a/${id}/f/index.html`)).status,
            404,
          );
          // The others keep what they had.
          assert.strictEqual((yield* e2eApi(world, "commenter", `/api/a/${id}`)).status, 200);
          assert.strictEqual((yield* e2eApi(world, "editor", `/api/a/${id}`)).status, 200);
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E11 keeps users/<self>/ documents private to one account",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>docs</p>" });
          yield* grantRole(world, id, "editor", "editor");
          yield* grantRole(world, id, "viewer", "viewer");
          yield* grantRole(world, id, "commenter", "commenter");
          const editorId = yield* accountOf(world, "editor");
          const viewerId = yield* accountOf(world, "viewer");

          // The owner is the account `local`.
          assert.strictEqual(yield* accountOf(world, "owner"), "local");
          const own = yield* writeDocViaApi(world, id, "users/local/note", { by: "owner", n: 1 });
          assert.strictEqual(own.status, 200, JSON.stringify(own.body));
          const mine = yield* writeDocViaApi(
            world,
            id,
            `users/${editorId}/note`,
            { by: "editor" },
            { who: "editor" },
          );
          assert.strictEqual(mine.status, 200, JSON.stringify(mine.body));
          const theirs = yield* writeDocViaApi(
            world,
            id,
            `users/${viewerId}/note`,
            { by: "viewer" },
            { who: "viewer" },
          );
          assert.strictEqual(theirs.status, 200, JSON.stringify(theirs.body));

          // Each account reads its own back.
          const readBack = yield* readDocViaApi(world, id, `users/${editorId}/note`, "editor");
          assert.strictEqual(readBack.status, 200);
          assert.deepEqual(readBack.body["doc"].data, { by: "editor" });

          // A foreign path refuses a read and a write, and the refusal carries none of the data.
          const refusals = [
            yield* readDocViaApi(world, id, `users/${editorId}/note`, "viewer"),
            yield* readDocViaApi(world, id, `users/${editorId}/note`, "owner"),
            yield* readDocViaApi(world, id, "users/local/note", "editor"),
            yield* writeDocViaApi(
              world,
              id,
              `users/${editorId}/note`,
              { evil: true },
              { who: "viewer" },
            ),
            yield* writeDocViaApi(world, id, "users/local/note", { evil: true }, { who: "editor" }),
            yield* writeDocViaApi(
              world,
              id,
              `users/${viewerId}/other`,
              { evil: true },
              { who: "owner" },
            ),
          ];
          for (const refused of refusals) {
            assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
            assert.notInclude(JSON.stringify(refused.body), 'editor"');
            assert.isUndefined(refused.body["doc"]);
          }
          // A stranger has no access to the artifact at all.
          assert.strictEqual(
            (yield* readDocViaApi(world, id, `users/${editorId}/note`, "stranger")).status,
            404,
          );

          // A list shows the caller's own `users/*` documents and no other account's.
          const listFor = (who: Who) =>
            Effect.map(e2eApi(world, who, `/api/a/${id}/d?prefix=users/&limit=100`), (listed) => {
              assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
              return (listed.body["docs"] as ReadonlyArray<{ path: string }>).map(
                (doc) => doc.path,
              );
            });
          assert.deepEqual(yield* listFor("editor"), [`users/${editorId}/note`]);
          assert.deepEqual(yield* listFor("viewer"), [`users/${viewerId}/note`]);
          assert.deepEqual(yield* listFor("owner"), ["users/local/note"]);
          const everyone = yield* e2eApi(world, "editor", `/api/a/${id}/d?limit=100`);
          assert.notInclude(JSON.stringify(everyone.body), viewerId);
          assert.notInclude(JSON.stringify(everyone.body), "users/local");
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E14 refuses a cross-site write and accepts the same write from the same origin",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>x</p>" });
          yield* grantRole(world, id, "editor", "editor");
          const session = world.sessions.editor;
          const good: Record<string, string> = {
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrf,
            "X-Pressbed": "1",
            "Sec-Fetch-Site": "same-origin",
            Origin: world.origin,
          };
          const path = `/api/a/${id}/d/notes/e14`;
          const write = (label: string, headers: Record<string, string>) =>
            e2eSend(world, "anon", path, { method: "PUT", json: { label }, headers });
          const without = (name: string) => {
            const copy = { ...good };
            delete copy[name];
            return copy;
          };

          const accepted = yield* write("same-origin", good);
          assert.strictEqual(accepted.status, 200, accepted.text);

          const refused: ReadonlyArray<readonly [string, Record<string, string>, number]> = [
            ["no X-Pressbed header", without("X-Pressbed"), 403],
            ["no Origin", without("Origin"), 403],
            ["a foreign Origin", { ...good, Origin: "http://evil.example.test" }, 403],
            ["Sec-Fetch-Site cross-site", { ...good, "Sec-Fetch-Site": "cross-site" }, 403],
            ["Sec-Fetch-Site same-site", { ...good, "Sec-Fetch-Site": "same-site" }, 403],
            ["Sec-Fetch-Site none", { ...good, "Sec-Fetch-Site": "none" }, 403],
            ["no CSRF token", without("X-CSRF-Token"), 403],
            ["a wrong CSRF token", { ...good, "X-CSRF-Token": "not-the-token" }, 403],
            ["a text/plain body", { ...good, "Content-Type": "text/plain" }, 415],
            ["a form body", { ...good, "Content-Type": "application/x-www-form-urlencoded" }, 415],
            ["a forged Host", { ...good, Host: "evil.example.test" }, 421],
          ];
          for (const [label, headers, status] of refused) {
            const res = yield* write(label, headers);
            assert.strictEqual(res.status, status, `${label}: ${res.text}`);
          }
          // No session at all.
          const bare = yield* e2eSend(world, "anon", path, {
            method: "PUT",
            json: { label: "bare" },
            headers: { "X-Pressbed": "1" },
          });
          assert.strictEqual(bare.status, 401);

          // Only the accepted write landed.
          const stored = yield* readDocViaApi(world, id, "notes/e14");
          assert.deepEqual(stored.body["doc"].data, { label: "same-origin" });
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E15 keeps a path out of its folder: no file or document read or write escapes",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>safe</p>" });
          const escapes = [
            "../x",
            "%2e%2e/x",
            "a/../../b",
            ".hidden",
            "_secret/x",
            "a//b",
            "%2e%2e%2fetc%2fpasswd",
            "..%2f..%2fetc%2fpasswd",
            "a%5C..%5Cb",
            "a\\b",
            "a%00b",
            "a%ff",
            "a%c0%af",
            "%252e%252e/x",
            "/etc/passwd",
            "a/./b",
            "a/.git/config",
          ];
          for (const path of escapes) {
            for (const kind of ["f", "d"] as const) {
              const read = yield* e2eSend(world, "owner", `/api/a/${id}/${kind}/${path}`);
              assert.include([400, 403, 404], read.status, `GET ${kind}/${path} ${read.text}`);
              assert.notInclude(read.text, "root:");
              const write = yield* e2eSend(world, "owner", `/api/a/${id}/${kind}/${path}`, {
                method: "PUT",
                json: { content: "x" },
              });
              assert.include([400, 403, 404], write.status, `PUT ${kind}/${path} ${write.text}`);
            }
          }
          // A commit cannot name a path outside the artifact either.
          for (const path of ["../evil.txt", "/abs.txt", "a/../../b.txt"]) {
            const bad = yield* e2eApi(world, "owner", `/api/a/${id}/v`, {
              json: { base: 1, files: { [path]: "x" } },
            });
            assert.strictEqual(bad.status, 400, `${path} ${JSON.stringify(bad.body)}`);
          }
          // A private document path is refused by name.
          const secret = yield* writeDocViaApi(world, id, "_secret/x", { a: 1 });
          assert.strictEqual(secret.status, 400);
          // Nothing leaked in: the artifact still has its one file at its one version.
          const versions = yield* e2eApi(world, "owner", `/api/a/${id}/v`);
          assert.strictEqual(versions.body["head"], 1);
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E20 builds a layer only over a type artifact and never changes a type afterwards",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const page = yield* makeArtifact(world, "page", { "index.html": "<p>page</p>" });

          // Every built-in type is created as asked.
          for (const type of ["page", "doc", "design", "slides", "sheet", "whiteboard", "type"]) {
            const made = yield* e2eApi(world, "owner", "/api/a", {
              json: { title: `E20 ${type} ${RUN}`, type },
            });
            assert.strictEqual(made.status, 200, `${type} ${JSON.stringify(made.body)}`);
            assert.strictEqual(made.body["artifact"].type, type);
          }
          // An unknown type is refused by the schema.
          const unknown = yield* e2eApi(world, "owner", "/api/a", {
            json: { title: "E20 evil", type: "evil" },
          });
          assert.strictEqual(unknown.status, 400);
          assert.include(unknown.body["error"], "doc");

          // A layer must name a type artifact: a page is not one, a missing one is not found.
          const overPage = yield* e2eApi(world, "owner", "/api/a", {
            json: { title: "E20 layer", type: "doc", layer: page },
          });
          assert.strictEqual(overPage.status, 400);
          assert.include(overPage.body["error"], "is not a type artifact");
          const overNothing = yield* e2eApi(world, "owner", "/api/a", {
            json: { title: "E20 layer", type: "doc", layer: "doc" },
          });
          assert.strictEqual(overNothing.status, 400);
          assert.include(overNothing.body["error"], "not found");

          // An update cannot change the type or the layer: the keys are not part of it.
          const before = (yield* e2eApi(world, "owner", `/api/a/${page}`)).body["artifact"];
          const patched = yield* e2eApi(world, "owner", `/api/a/${page}`, {
            method: "PATCH",
            json: { title: `E20 retitled ${RUN}`, type: "doc", typeLayer: page, layer: page },
          });
          assert.strictEqual(patched.status, 200, JSON.stringify(patched.body));
          assert.strictEqual(patched.body["artifact"].type, "page");
          assert.strictEqual(patched.body["artifact"].typeLayer, null);
          assert.strictEqual(patched.body["artifact"].title, `E20 retitled ${RUN}`);
          const after = (yield* e2eApi(world, "owner", `/api/a/${page}`)).body["artifact"];
          assert.strictEqual(after.type, before.type);
          assert.strictEqual(after.typeLayer, before.typeLayer);

          // Creating is the owner's door: an editor of another artifact cannot create one.
          const editorMade = yield* e2eApi(world, "editor", "/api/a", {
            json: { title: "E20 by editor", type: "doc" },
          });
          assert.strictEqual(editorMade.status, 403, JSON.stringify(editorMade.body));
        }),
      { timeout: 60_000 },
    );
  });

  // ---------------------------------------------------------------------------------------------
  // The site world: the site listener, a passive viewer and an instance admin.
  // ---------------------------------------------------------------------------------------------
  it.layer(siteWorldLayer, { timeout: 180_000 })("site world", (it) => {
    it.effect(
      "E16 serves content only from the sandboxed site origin, with no way to the shell",
      () =>
        Effect.gen(function* () {
          const world = yield* SiteWorldService;
          const id = yield* legacyArtifact(world, "doc", {
            "index.html": "<p>E16 typed body</p>",
            "project/doc.html": "<p>E16 project body</p>",
          });
          const shell = yield* openShell(world, "owner", id);
          const frame = mustFrame(shell);
          assert.strictEqual(frame.origin, world.site);
          assert.notStrictEqual(frame.origin, world.origin);
          assert.match(frame.hash, /^#n=[A-Za-z0-9_-]{16,}$/u);

          // The iframe is sandboxed with no `allow-same-origin`, and the shell page says so.
          const tag = /<iframe[^>]*>/u.exec(shell.text)?.[0] ?? "";
          const sandbox = /\ssandbox="([^"]*)"/u.exec(tag)?.[1] ?? "";
          assert.include(sandbox.split(" "), "allow-scripts");
          assert.notMatch(sandbox, /allow-same-origin|allow-top-navigation|allow-popups/u);
          assert.include(tag, 'referrerpolicy="no-referrer"');

          // The framed file carries a sandbox CSP and the common headers.
          const served = yield* frameFile(world, frame, "index.html");
          assert.strictEqual(served.status, 200, served.text);
          const csp = served.headers["content-security-policy"] ?? "";
          assert.isTrue(csp.startsWith("sandbox allow-scripts"), csp);
          assert.notMatch(csp, /allow-same-origin|allow-top-navigation|allow-popups/u);
          COMMON_FRAME_HEADERS(served);
          assert.strictEqual(served.headers["cache-control"], "private, no-store");

          // A typed artifact has no raw page and no share page: both are plain misses.
          for (const path of [`/f/${id}/raw`, `/s/${frame.token}`, `/s/${id}`]) {
            const res = yield* send(world.server, path, {
              token: null,
              accept: "text/html",
              headers: cookieOf(world, "owner"),
            });
            assert.strictEqual(res.status, 404, `${path} ${res.text.slice(0, 120)}`);
          }
          // The API file route hands the bytes over as data, never as a page.
          const data = yield* e2eSend(world, "owner", `/api/a/${id}/f/index.html`, {
            accept: "*/*",
          });
          assert.strictEqual(data.status, 200);
          assert.include(data.headers["content-disposition"] ?? "", "attachment");
          assert.include(
            data.headers["content-security-policy"] ?? "",
            "sandbox; default-src 'none'",
          );
          assert.strictEqual(data.headers["x-content-type-options"], "nosniff");
          assert.include(data.headers["cache-control"] ?? "", "no-store");

          // A forged token and a tampered real token get one and the same blank 404.
          const forged = yield* siteSend(world, `/c/${"A".repeat(frame.token.length)}/index.html`);
          const flipped = `${frame.token.slice(0, -1)}${frame.token.endsWith("A") ? "B" : "A"}`;
          const tampered = yield* siteSend(world, `/c/${flipped}/index.html`);
          const wrongKind = yield* siteSend(world, `/c/not-a-token/index.html`);
          for (const res of [forged, tampered, wrongKind]) {
            assert.strictEqual(res.status, 404);
            assert.strictEqual(res.text, forged.text);
            assert.strictEqual(res.headers["access-control-allow-origin"], "*");
            assert.isUndefined(res.headers["set-cookie"]);
          }

          // The site listener serves reads only, and the path cannot climb out.
          for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
            const res = yield* frameFile(world, frame, "index.html", { method });
            assert.strictEqual(res.status, 405, method);
            assert.strictEqual(res.headers["allow"], "GET, HEAD, OPTIONS");
          }
          for (const path of ["..%2fx", "%2e%2e/x", "a%5Cb", "missing.html"]) {
            assert.strictEqual((yield* frameFile(world, frame, path)).status, 404, path);
          }
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E17 trusts a Tailscale header only on the loopback proxy, and only for reads",
      () =>
        Effect.gen(function* () {
          const world = yield* SiteWorldService;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>E17</p>" });
          yield* grantEmail(world, id, PASSIVE, "editor");

          // On the loopback proxy the header is an identity: the page reads, with no cookie.
          const shell = yield* openShell(world, "passive", id);
          assert.strictEqual(shell.status, 200, shell.text.slice(0, 200));
          assert.include(shell.text, `ts:${PASSIVE}`);
          assert.isDefined(frameOf(shell.text));
          assert.isUndefined(shell.headers["set-cookie"]);
          const read = yield* sSend(world, "passive", `/api/a/${id}`);
          assert.strictEqual(read.status, 200, read.text);
          assert.isUndefined(read.headers["set-cookie"]);
          const head = yield* sSend(world, "passive", `/api/a/${id}`, { method: "HEAD" });
          assert.strictEqual(head.status, 200);
          assert.isUndefined(head.headers["set-cookie"]);

          // The same header on the control listener is only a header: nobody signed in.
          const direct = yield* send(world.server, `/api/a/${id}`, {
            token: null,
            headers: { "Tailscale-User-Login": PASSIVE, "Sec-Fetch-Site": "same-origin" },
          });
          assert.strictEqual(direct.status, 401, direct.text);
          const directShell = yield* send(world.server, `/f/${id}`, {
            token: null,
            accept: "text/html",
            headers: { "Tailscale-User-Login": PASSIVE },
          });
          assert.isUndefined(frameOf(directShell.text));
          // A development header is not an identity anywhere.
          for (const proxy of [true, false]) {
            const dev = yield* send(world.server, `/api/a/${id}`, {
              token: null,
              proxy,
              headers: { "X-Dev-User": "owner@example.test" },
            });
            assert.strictEqual(dev.status, 401, `proxy=${proxy}`);
          }
          // A stranger header sees nothing: no grant, no frame.
          const other = yield* send(world.server, `/f/${id}`, {
            token: null,
            accept: "text/html",
            proxy: true,
            headers: {
              "Tailscale-User-Login": "other@example.test",
              "Sec-Fetch-Site": "same-origin",
            },
          });
          assert.isUndefined(frameOf(other.text));

          // A passive identity never writes, with or without the browser headers.
          for (const headers of [
            {},
            { "X-Pressbed": "1", Origin: `http://127.0.0.1:${world.server.proxyPort}` },
          ]) {
            const write = yield* sSend(world, "passive", `/api/a/${id}/d/notes/e17`, {
              method: "PUT",
              json: { evil: true },
              headers,
            });
            assert.include([401, 403], write.status, write.text);
          }
          const stored = yield* readDocViaApi(world, id, "notes/e17");
          assert.strictEqual(stored.status, 404);

          // A non-loopback bind with these flags is refused before the server listens.
          const port = 41000 + (process.pid % 2000);
          const refusal = yield* Effect.callback<{ code: number | null; out: string }>((resume) => {
            const dir = world.work;
            const child = spawn(
              process.execPath,
              [
                MAIN,
                "--port",
                String(port),
                "--proxy-host",
                "0.0.0.0",
                "--proxy-port",
                String(port + 1),
                "--trust-tailscale-identity",
                "--tailscale-viewer",
                "--data-dir",
                `${dir}/refused-data`,
                "--token-file",
                `${world.server.dir}/token`,
              ],
              { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
            );
            let out = "";
            child.stdout?.on("data", (chunk: Buffer) => {
              out += chunk.toString();
            });
            child.stderr?.on("data", (chunk: Buffer) => {
              out += chunk.toString();
            });
            const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
            child.once("exit", (code) => {
              clearTimeout(timer);
              resume(Effect.succeed({ code, out }));
            });
            return Effect.sync(() => {
              clearTimeout(timer);
              child.kill("SIGKILL");
            });
          });
          assert.isNotNull(refusal.code);
          assert.notStrictEqual(refusal.code, 0);
          assert.include(refusal.out.toLowerCase(), "loopback");
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E18 refuses a forged Host on a session write, and the site listener takes no write",
      () =>
        Effect.gen(function* () {
          const world = yield* SiteWorldService;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>E18</p>" });
          yield* grantRole(world, id, "editor", "editor");
          const path = `/api/a/${id}/d/notes/e18`;
          const session = world.sessions.editor;
          const headers = (origin: string, host?: string): Record<string, string> => ({
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrf,
            "X-Pressbed": "1",
            "Sec-Fetch-Site": "same-origin",
            Origin: origin,
            ...(host === undefined ? {} : { Host: host }),
          });

          // The control listener.
          for (const host of [
            "evil.example.test",
            "evil.example.test:80",
            "127.0.0.1.evil.example.test",
          ]) {
            const res = yield* send(world.server, path, {
              token: null,
              method: "PUT",
              json: { host },
              headers: headers(world.origin, host),
            });
            assert.strictEqual(res.status, 421, `control ${host}: ${res.text}`);
          }
          // A forged forwarded host does not rescue a direct caller.
          const forwarded = yield* send(world.server, path, {
            token: null,
            method: "PUT",
            json: { forwarded: true },
            headers: {
              ...headers(world.origin, "evil.example.test"),
              "X-Forwarded-Host": `127.0.0.1:${world.server.port}`,
            },
          });
          assert.strictEqual(forwarded.status, 421, forwarded.text);
          // The right Host passes the gate.
          const fine = yield* send(world.server, path, {
            token: null,
            method: "PUT",
            json: { host: "right" },
            headers: headers(world.origin),
          });
          assert.strictEqual(fine.status, 200, fine.text);

          // The proxy listener has the same gate.
          const proxyOrigin = `http://127.0.0.1:${world.server.proxyPort}`;
          const forgedProxy = yield* send(world.server, path, {
            token: null,
            proxy: true,
            method: "PUT",
            json: { host: "evil" },
            headers: headers(proxyOrigin, "evil.example.test"),
          });
          assert.strictEqual(forgedProxy.status, 421, forgedProxy.text);
          const rightProxy = yield* send(world.server, path, {
            token: null,
            proxy: true,
            method: "PUT",
            json: { host: "right" },
            headers: headers(world.origin, `127.0.0.1:${world.server.port}`),
          });
          assert.notStrictEqual(rightProxy.status, 421, rightProxy.text);

          // The site listener takes no write at all, whatever its Host says.
          for (const host of [undefined, "evil.example.test"]) {
            for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
              const res = yield* siteSend(world, `/c/anything/index.html`, {
                method,
                ...(host === undefined ? {} : { headers: { Host: host } }),
              });
              assert.strictEqual(res.status, 405, `${method} ${host}`);
              assert.strictEqual(res.headers["allow"], "GET, HEAD, OPTIONS");
            }
          }
          // Only the right-Host control write landed.
          const stored = yield* readDocViaApi(world, id, "notes/e18");
          assert.deepEqual(stored.body["doc"].data, { host: "right" });
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E19 gives a content link only to a signed-in reader with a grant, and a revoke ends it",
      () =>
        Effect.gen(function* () {
          const world = yield* SiteWorldService;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>E19</p>" });
          yield* grantRole(world, id, "viewer", "viewer");

          // Nobody without a grant gets a frame; the shell says no.
          for (const actor of ["stranger", "passive"] as const) {
            const shell = yield* openShell(world, actor, id);
            assert.isUndefined(frameOf(shell.text), actor);
          }
          const anon = yield* send(world.server, `/f/${id}`, { token: null, accept: "text/html" });
          assert.isUndefined(frameOf(anon.text));

          // The viewer gets a link and the site serves it.
          const first = mustFrame(yield* openShell(world, "viewer", id));
          const content = yield* frameFile(world, first, "index.html");
          assert.strictEqual(content.status, 200, content.text);
          assert.include(content.text, "<p>E19</p>");
          const renewed = yield* renewLease(world, "viewer", id, first);
          assert.strictEqual(renewed.status, 200, renewed.text);
          assert.strictEqual(JSON.parse(renewed.text).ok, true);
          assert.isString(JSON.parse(renewed.text).expiresAt);

          // The revoke ends the link at once: the file, the renewal, and a fresh shell all say no.
          const revoked = yield* revokeEmail(world, id, world.sessions.viewer.email);
          assert.strictEqual(revoked.status, 200, JSON.stringify(revoked.body));
          assert.strictEqual((yield* frameFile(world, first, "index.html")).status, 404);
          assert.strictEqual((yield* renewLease(world, "viewer", id, first)).status, 404);
          assert.isUndefined(frameOf((yield* openShell(world, "viewer", id)).text));

          // A new grant does not bring the old link back; a fresh shell mints a new one.
          yield* grantRole(world, id, "viewer", "viewer");
          assert.strictEqual((yield* frameFile(world, first, "index.html")).status, 404);
          assert.strictEqual((yield* renewLease(world, "viewer", id, first)).status, 404);
          const second = mustFrame(yield* openShell(world, "viewer", id));
          assert.notStrictEqual(second.token, first.token);
          assert.strictEqual((yield* frameFile(world, second, "index.html")).status, 200);
          assert.strictEqual((yield* renewLease(world, "viewer", id, second)).status, 200);
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "PROOF-REVOKE drops a revoked reader's link and stream at once and leaves the others alone",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const world = yield* SiteWorldService;
            const id = yield* makeArtifact(world, "page", { "index.html": "<p>revoke</p>" });
            yield* grantRole(world, id, "editor", "editor");
            yield* grantRole(world, id, "commenter", "editor");
            yield* grantRole(world, id, "viewer", "viewer");
            const readers = ["owner", "editor", "commenter", "viewer"] as const;

            const frames = new Map<string, Frame>();
            const streams = new Map<string, Stream>();
            for (const reader of readers) {
              const frame = mustFrame(yield* openShell(world, reader, id));
              frames.set(reader, frame);
              assert.isAbove(frame.jti.length, 5, `${reader} has a lease id`);
              assert.strictEqual(
                (yield* frameFile(world, frame, "index.html")).status,
                200,
                reader,
              );
              const stream = yield* openStream(
                world,
                `/api/events?a=${id}&lease=${frame.jti}`,
                cookieOf(world, reader),
              );
              assert.strictEqual(stream.status, 200, reader);
              assert.isTrue(yield* until(() => stream.text().includes(": ready"), 5_000), reader);
              streams.set(reader, stream);
            }
            const tokens = new Set([...frames.values()].map((frame) => frame.token));
            assert.strictEqual(tokens.size, readers.length, "one link per reader");

            // The revoke.
            const revoked = yield* revokeEmail(world, id, world.sessions.viewer.email);
            assert.strictEqual(revoked.status, 200, JSON.stringify(revoked.body));

            // The dropped reader loses the link on the very next request.
            const viewerFrame = frames.get("viewer") as Frame;
            assert.strictEqual((yield* frameFile(world, viewerFrame, "index.html")).status, 404);
            assert.strictEqual((yield* renewLease(world, "viewer", id, viewerFrame)).status, 404);
            // And the stream says `revoked` and ends.
            const dropped = streams.get("viewer") as Stream;
            assert.isTrue(
              yield* until(() => dropped.text().includes("event: revoked"), 8_000),
              dropped.text(),
            );
            assert.include(dropped.text(), '"revoked":true');
            assert.isTrue(yield* until(() => dropped.ended(), 8_000));

            // Nobody else hears it, and every other link still serves and renews.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2_500)));
            for (const reader of ["owner", "editor", "commenter"] as const) {
              const stream = streams.get(reader) as Stream;
              assert.notInclude(stream.text(), "revoked", `${reader} stream`);
              assert.isFalse(stream.ended(), `${reader} stream stays open`);
              const frame = frames.get(reader) as Frame;
              assert.strictEqual(
                (yield* frameFile(world, frame, "index.html")).status,
                200,
                reader,
              );
              assert.strictEqual((yield* renewLease(world, reader, id, frame)).status, 200, reader);
              // They can still open a fresh shell.
              assert.isDefined(frameOf((yield* openShell(world, reader, id)).text), reader);
            }
            // The polling door agrees for the dropped reader.
            const poll = yield* sSend(
              world,
              "viewer",
              `/api/events/poll?a=${id}&since=0&timeout=1`,
            );
            assert.isTrue(poll.status === 404 || poll.text.includes("revoked"), poll.text);
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "PROOF-CSP pins the exact policy of typed, plain and inert files and the /_/ assets",
      () =>
        Effect.gen(function* () {
          const world = yield* SiteWorldService;
          const { site } = world;
          const shellOrigin = world.origin;
          const INERT = `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${shellOrigin}`;
          const DOC_FRAMES = "https://www.youtube-nocookie.com https://player.vimeo.com";
          const PREFIX = `<!doctype html><script src="${site}/_/rt.js"></script>`;

          // Typed: the golden is spelled out here, with the bundle name read from the header.
          let docBundle = "";
          for (const type of ["doc", "design", "slides", "sheet", "whiteboard"]) {
            const id = yield* legacyArtifact(world, type, {
              "index.html": `<!doctype html><title>${type}</title><p>typed ${type}</p>`,
              "project/p.html": `<!doctype html><p>project ${type}</p>`,
            });
            const frame = mustFrame(yield* openShell(world, "owner", id));
            const own = `${site}/c/${frame.token}/`;
            const served = yield* frameFile(world, frame, "index.html");
            assert.strictEqual(served.status, 200, `${type} ${served.text}`);
            const csp = served.headers["content-security-policy"] ?? "";
            const bundle = new RegExp(`/_/(types/${type}\\.[0-9a-f]{8}\\.js)`, "u").exec(csp)?.[1];
            assert.isDefined(bundle, `${type}: ${csp}`);
            assert.strictEqual(
              csp,
              [
                "sandbox allow-scripts allow-forms allow-modals allow-downloads",
                "default-src 'none'",
                `script-src ${own} ${site}/_/rt.js ${site}/_/shot.js ${site}/_/${bundle}`,
                `style-src 'unsafe-inline' ${own} ${site}/_/kit.css`,
                `font-src data: ${own} ${site}/_/hanken.woff2`,
                `img-src data: blob: ${own}`,
                `media-src data: blob: ${own}`,
                `connect-src ${own} ${site}/_/kit.css ${site}/_/hanken.woff2`,
                `frame-src ${type === "doc" ? DOC_FRAMES : "'none'"}`,
                "form-action 'none'",
                `base-uri ${own}`,
                `frame-ancestors ${shellOrigin}`,
              ].join("; "),
              type,
            );
            // No inline script and no library folder for a typed artifact.
            const scriptSrc = /script-src[^;]*/u.exec(csp)?.[0] ?? "";
            assert.notInclude(scriptSrc, "unsafe-inline");
            assert.notInclude(csp, "/_/lib/");
            COMMON_FRAME_HEADERS(served);
            assert.strictEqual(served.headers["cache-control"], "private, no-store");
            assert.include(served.headers["vary"] ?? "", "Sec-Fetch-Dest");
            // The framed HTML carries the runtime ahead of it; a plain fetch does not.
            assert.isTrue(served.text.startsWith(PREFIX), `${type} framed`);
            const bare = yield* frameFile(world, frame, "index.html", {
              headers: { "Sec-Fetch-Dest": "empty" },
            });
            assert.isFalse(bare.text.startsWith(PREFIX), `${type} not framed`);

            // `project/*` of a typed artifact is inert: no script, no runtime, no network.
            const inert = yield* frameFile(world, frame, "project/p.html");
            assert.strictEqual(inert.status, 200, `${type} ${inert.text}`);
            assert.strictEqual(inert.headers["content-security-policy"], INERT, type);
            assert.isFalse(inert.text.startsWith(PREFIX), `${type} inert`);
            COMMON_FRAME_HEADERS(inert);
            if (type === "doc") docBundle = bundle ?? "";
          }

          // A plain page may run its own inline script, with the library folder and no third party.
          const page = yield* makeArtifact(world, "page", { "index.html": "<p>plain</p>" });
          const pageFrame = mustFrame(yield* openShell(world, "owner", page));
          const own = `${site}/c/${pageFrame.token}/`;
          const plain = yield* frameFile(world, pageFrame, "index.html");
          assert.strictEqual(plain.status, 200);
          assert.strictEqual(
            plain.headers["content-security-policy"],
            [
              "sandbox allow-scripts allow-forms allow-modals allow-downloads",
              "default-src 'none'",
              `script-src 'unsafe-inline' ${own} ${site}/_/rt.js ${site}/_/shot.js ${site}/_/lib/`,
              `style-src 'unsafe-inline' ${own} ${site}/_/kit.css`,
              `font-src data: ${own} ${site}/_/hanken.woff2`,
              `img-src data: blob: ${own}`,
              `media-src data: blob: ${own}`,
              `connect-src ${own} ${site}/_/kit.css ${site}/_/hanken.woff2`,
              "frame-src 'none'",
              "form-action 'none'",
              `base-uri ${own}`,
              `frame-ancestors ${shellOrigin}`,
            ].join("; "),
          );
          assert.isTrue(plain.text.startsWith(PREFIX));

          // The typed artifact made through the API holds `project/` only, and it is inert too.
          const made = yield* createArtifactViaApi(world, {
            title: `S2 api doc ${RUN}`,
            type: "doc",
          });
          yield* commit(world, made, { "project/doc.html": "<p>api doc</p>" });
          const rejected = yield* e2eApi(world, "owner", `/api/a/${made}/v`, {
            json: { base: 1, files: { "index.html": "<p>no</p>" } },
          });
          assert.strictEqual(rejected.status, 400);
          assert.include(rejected.body["error"], "write only under project/");
          const madeFrame = mustFrame(yield* openShell(world, "owner", made));
          const apiInert = yield* frameFile(world, madeFrame, "project/doc.html");
          assert.strictEqual(apiInert.headers["content-security-policy"], INERT);
          assert.isFalse(apiInert.text.startsWith(PREFIX));

          // The shared assets under `/_/`.
          for (const asset of ["rt.js", "shot.js", "kit.css", "hanken.woff2", docBundle]) {
            const path = `/_/${asset}`;
            const got = yield* siteSend(world, path);
            assert.strictEqual(got.status, 200, path);
            COMMON_FRAME_HEADERS(got);
            const etag = got.headers["etag"] ?? "";
            assert.match(etag, /^"[0-9a-f]{16}"$/u, path);
            const cacheable = asset.startsWith("types/")
              ? "public, max-age=31536000, immutable"
              : "public, no-cache";
            assert.strictEqual(got.headers["cache-control"], cacheable, path);
            const revalidated = yield* siteSend(world, path, {
              headers: { "If-None-Match": etag },
            });
            assert.strictEqual(revalidated.status, 304, path);
            const head = yield* siteSend(world, path, { method: "HEAD" });
            assert.strictEqual(head.status, 200, path);
            assert.strictEqual(head.bytes.length, 0, path);
            assert.strictEqual(head.headers["etag"], etag, path);
          }
          // Nothing else lives there: the old shell scripts are gone and no path escapes.
          for (const path of [
            "/_/artifact.js",
            "/_/gallery.js",
            "/_/nope.js",
            "/_/",
            "/_/lib/",
            "/_/lib/..%2frt.js",
            "/_/%2e%2e/rt.js",
            "/_/lib/a/b.js",
            "/_/types/doc.js",
          ]) {
            const res = yield* siteSend(world, path);
            assert.strictEqual(res.status, 404, path);
            assert.isUndefined(res.headers["set-cookie"], path);
          }
          const post = yield* siteSend(world, "/_/rt.js", { method: "POST" });
          assert.strictEqual(post.status, 405);
          assert.strictEqual(post.headers["allow"], "GET, HEAD, OPTIONS");
          const options = yield* siteSend(world, "/_/rt.js", {
            method: "OPTIONS",
            headers: { Origin: "null", "Access-Control-Request-Method": "GET" },
          });
          assert.strictEqual(options.status, 204);

          // A bare content link goes to its folder.
          const bareLink = yield* siteSend(world, `/c/${pageFrame.token}`);
          assert.strictEqual(bareLink.status, 302);
          assert.strictEqual(bareLink.headers["location"], `/c/${pageFrame.token}/`);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "PROOF-CHATS keeps every agent chat with the owner and shows nobody else a word of it",
      () =>
        Effect.gen(function* () {
          const world = yield* SiteWorldService;
          const SECRET = `s2-secret-${RUN}`;
          const id = yield* makeArtifact(world, "page", { "index.html": "<p>chats</p>" });
          yield* grantRole(world, id, "editor", "editor");
          yield* grantRole(world, id, "commenter", "commenter");
          yield* grantRole(world, id, "viewer", "viewer");
          yield* grantEmail(world, id, PASSIVE, "viewer");

          const created = yield* e2eApi(world, "owner", `/api/a/${id}/chat`, {
            json: { host: "e2e-host", title: `Chat ${RUN}`, text: SECRET },
          });
          assert.strictEqual(created.status, 200, JSON.stringify(created.body));
          const sid = String(created.body["chat"].sid);
          assert.strictEqual(created.body["chat"].agent, "requested");

          // The owner sees it.
          const ownList = yield* e2eApi(world, "owner", `/api/a/${id}/chat`);
          assert.strictEqual(ownList.status, 200);
          assert.deepEqual(
            (ownList.body["chats"] as ReadonlyArray<{ sid: string }>).map((chat) => chat.sid),
            [sid],
          );
          const ownGet = yield* e2eApi(world, "owner", `/api/a/${id}/chat/${sid}`);
          assert.strictEqual(ownGet.body["chat"].msgs[0].text, SECRET);
          const rev = ownGet.body["chat"].rev;

          const actors: ReadonlyArray<readonly [string, Actor]> = [
            ["admin", "admin"],
            ["editor", "editor"],
            ["commenter", "commenter"],
            ["viewer", "viewer"],
            ["passive", "passive"],
            ["stranger", "stranger"],
            ["anon", "anon"],
          ];
          const tryTool = (actor: Actor, name: string, args: unknown) =>
            sApi(world, actor, "/mcp", {
              json: {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
              },
            });
          for (const [label, actor] of actors) {
            const calls: ReadonlyArray<readonly [string, Req]> = [
              [`/api/a/${id}/chat`, {}],
              [`/api/a/${id}/chat/${sid}`, {}],
              [
                `/api/a/${id}/chat`,
                { json: { host: "e2e-host", title: "forged", text: "forged" } },
              ],
              [`/api/a/${id}/chat/${sid}/reply`, { json: { text: "forged reply" } }],
              [`/api/a/${id}/chat/${sid}/retry`, { method: "POST", json: {} }],
              [`/api/a/${id}/d/_chats/${sid}`, {}],
              [`/api/a/${id}/d/_chats/forged`, { method: "PUT", json: { evil: true } }],
              [`/api/a/${id}/d/_chats/${sid}`, { method: "DELETE" }],
              [`/api/a/${id}/d?prefix=_chats&limit=100`, {}],
              [`/api/a/${id}/d?limit=100`, {}],
            ];
            for (const [path, req] of calls) {
              const res = yield* sSend(world, actor, path, req);
              const where = `${label} ${req.method ?? (req.json === undefined ? "GET" : "POST")} ${path}`;
              assert.notInclude(res.text, SECRET, where);
              assert.notInclude(res.text, "forged", `${where} echoed`);
              if (path.includes("/d?")) {
                // A list is allowed to answer, but it never names a chat.
                assert.notInclude(res.text, "_chats", where);
              } else {
                assert.include([401, 403, 404], res.status, `${where} → ${res.status} ${res.text}`);
              }
            }
            // The same doors over MCP.
            for (const [name, args] of [
              ["chat_list", { ref: id }],
              ["chat_get", { ref: id, sid }],
              ["chat_create", { ref: id, host: "e2e-host", title: "forged", text: "forged" }],
              ["chat_reply", { ref: id, sid, text: "forged reply" }],
              ["chat_retry", { ref: id, sid }],
              ["artifact_doc_get", { ref: id, path: `_chats/${sid}` }],
              ["artifact_doc_put", { ref: id, path: "_chats/forged", data: { evil: true } }],
              ["artifact_doc_delete", { ref: id, path: `_chats/${sid}` }],
              ["artifact_doc_list", { ref: id, prefix: "_chats" }],
            ] as const) {
              const res = yield* tryTool(actor, name, args);
              const where = `${label} mcp ${name}`;
              const text = JSON.stringify(res.body);
              assert.notInclude(text, SECRET, where);
              if (name !== "artifact_doc_list") {
                assert.isTrue(
                  res.status !== 200 ||
                    res.body["result"]?.isError === true ||
                    res.body["error"] !== undefined,
                  `${where} → ${res.status} ${text.slice(0, 200)}`,
                );
              } else {
                assert.notInclude(text, "_chats/", where);
              }
            }
          }

          // The owner's own generic doc door does not remove or forge a chat either.
          const wipe = yield* e2eApi(world, "owner", `/api/a/${id}/d/_chats/${sid}`, {
            method: "DELETE",
          });
          assert.strictEqual(wipe.status, 403, JSON.stringify(wipe.body));
          for (const path of [
            "_chats/forged",
            "_chats/foreign",
            "_chats/%2e%2e/x",
            "_chats/../x",
          ]) {
            const forged = yield* e2eSend(world, "owner", `/api/a/${id}/d/${path}`, {
              method: "PUT",
              json: { msgs: [{ by: "local", text: "forged", time: "now" }] },
            });
            assert.include([400, 403, 404], forged.status, `${path} ${forged.text}`);
          }
          // Only the owner and the machine that runs the agent change a chat. A node key binds the
          // thread once and reports a failure; nobody else can.
          const bound = yield* e2eApi(
            world,
            { key: world.keys.node },
            `/api/a/${id}/chat/${sid}/reply`,
            {
              json: { thread: `thread-${RUN}`, state: "failed", error: "agent offline" },
            },
          );
          assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
          assert.strictEqual(bound.body["chat"].agent, "failed");
          assert.strictEqual(bound.body["chat"].thread, `thread-${RUN}`);
          const retried = yield* e2eApi(world, "owner", `/api/a/${id}/chat/${sid}/retry`, {
            method: "POST",
            json: {},
          });
          assert.strictEqual(retried.status, 200, JSON.stringify(retried.body));
          assert.strictEqual(retried.body["chat"].agent, "requested");
          assert.strictEqual(retried.body["chat"].error, "");

          // The owner's own keys act for the owner and no further. A read key reads and writes
          // nothing; a write key reaches a chat only through the chat routes; a node key may bind a
          // thread and report a state, and it has no MCP door at all.
          const keyReq = (key: string, path: string, req: Req) =>
            sSend(world, { key }, `/api/a/${id}${path}`, req);
          const keyTool = (key: string, name: string, args: unknown) =>
            sApi(world, { key }, "/mcp", {
              json: {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
              },
            });
          const writes: ReadonlyArray<readonly [string, Req]> = [
            ["/chat", { json: { host: "e2e-host", title: "forged", text: "forged" } }],
            [`/chat/${sid}/reply`, { json: { text: "forged reply" } }],
            [`/chat/${sid}/retry`, { method: "POST", json: {} }],
            ["/d/_chats/forged", { method: "PUT", json: { evil: true } }],
            [`/d/_chats/${sid}`, { method: "DELETE" }],
          ];
          const generic = writes.slice(3);
          for (const [path, req] of writes) {
            const ro = yield* keyReq(world.keys.ro, path, req);
            assert.strictEqual(ro.status, 403, `ro ${path} ${ro.text}`);
            const node = yield* keyReq(world.keys.node, path, req);
            assert.strictEqual(node.status, 403, `node ${path} ${node.text}`);
          }
          for (const [path, req] of generic) {
            const rw = yield* keyReq(world.keys.rw, path, req);
            assert.strictEqual(rw.status, 403, `rw ${path} ${rw.text}`);
            assert.include(rw.text, "own capabilit");
          }
          for (const key of [world.keys.ro, world.keys.rw]) {
            for (const [name, args] of [
              ["artifact_doc_put", { ref: id, path: "_chats/forged", data: { evil: true } }],
              ["artifact_doc_delete", { ref: id, path: `_chats/${sid}` }],
            ] as const) {
              assert.strictEqual((yield* keyTool(key, name, args)).status, 403, name);
            }
          }
          for (const name of ["chat_create", "chat_reply", "chat_retry"] as const) {
            const ro = yield* keyTool(world.keys.ro, name, {
              ref: id,
              sid,
              host: "e2e-host",
              title: "forged",
              text: "forged",
            });
            assert.strictEqual(ro.status, 403, name);
          }
          for (const name of [
            "chat_list",
            "chat_get",
            "artifact_doc_get",
            "artifact_doc_put",
          ] as const) {
            const node = yield* keyTool(world.keys.node, name, {
              ref: id,
              sid,
              path: `_chats/${sid}`,
            });
            assert.strictEqual(node.status, 403, `node ${name}`);
          }
          const nodeText = yield* keyReq(world.keys.node, `/chat/${sid}/reply`, {
            json: { text: "forged reply" },
          });
          assert.strictEqual(nodeText.status, 403);
          assert.include(nodeText.text, "binds a thread and reports a state");

          // Nothing the refused callers sent landed: the chat is as the owner and the node left it.
          const after = yield* e2eApi(world, "owner", `/api/a/${id}/chat/${sid}`);
          assert.strictEqual(after.body["chat"].msgs.length, 1);
          assert.strictEqual(after.body["chat"].msgs[0].text, SECRET);
          assert.isAtLeast(after.body["chat"].rev, rev);
          const chats = yield* e2eApi(world, "owner", `/api/a/${id}/chat`);
          assert.strictEqual(chats.body["chats"].length, 1);

          // A chat is no part of a version.
          const versions = yield* e2eApi(world, "owner", `/api/a/${id}/v`);
          assert.notInclude(JSON.stringify(versions.body), SECRET);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E24 runs no inline script of a typed artifact and serves its project files inert",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const world = yield* SiteWorldService;
            const browser = yield* launchBrowser;
            const context = yield* openSignedInContext(browser, world, "owner");
            const HOSTILE =
              "<!doctype html><title>safe</title><body><p>E24</p>" +
              `<img src="x" onerror="document.body.dataset.ran='handler'">` +
              `<script>document.body.dataset.inline='script'</script></body>`;

            const load = (id: string) => Effect.promise(() => loadFramed(context, world, id));

            // The typed artifact: nothing inline runs, and the browser says why.
            const typedId = yield* legacyArtifact(world, "doc", {
              "index.html": HOSTILE,
              "project/doc.html": HOSTILE,
            });
            const typed = yield* load(typedId);
            assert.deepEqual(typed.seen, { handler: null, script: null });
            assert.isTrue(
              typed.messages.some((text) => text.includes("Content Security Policy")),
              typed.messages.join("\n"),
            );

            // The control: an ordinary page runs the same markup, so the check can tell.
            const plainId = yield* makeArtifact(world, "page", { "index.html": HOSTILE });
            const plain = yield* load(plainId);
            assert.deepEqual(plain.seen, { handler: "handler", script: "script" });

            // `project/*` is inert even when it is opened as a page of its own.
            const shell = yield* openShell(world, "owner", typedId);
            const frame = mustFrame(shell);
            const viaFrame = yield* frameFile(world, frame, "project/doc.html");
            assert.strictEqual(
              viaFrame.headers["content-security-policy"],
              `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${world.origin}`,
            );
            assert.isFalse(viaFrame.text.startsWith("<!doctype html><script"));
            const inert = yield* Effect.promise(() =>
              loadInert(context, `${world.site}/c/${frame.token}/project/doc.html`),
            );
            assert.deepEqual(inert, { handler: null, script: null, runtime: false });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E29 gives the frame one frozen bridge that holds the reader to their role",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const world = yield* SiteWorldService;
            const browser = yield* launchBrowser;
            const PAGE = `<!doctype html><title>bridge</title><body><script>
(async () => {
  const p = window.pressbed;
  const out = {};
  const attempt = async (label, run) => {
    try { out[label] = { ok: await run() }; }
    catch (error) { out[label] = { err: String((error && error.message) || error) }; }
  };
  out.frozen = Object.isFrozen(p);
  out.hidden = !Object.keys(window).includes("pressbed");
  out.aliases = ["canvi", "claude", "easel"].every((name) => window[name] === p);
  out.locked = (() => {
    try { Object.defineProperty(window, "pressbed", { value: 1 }); return false; }
    catch (error) { return true; }
  })();
  out.unknownCap = Object.keys(p.use("nope")).length;
  await attempt("caps", () => p.use("sys").caps());
  await attempt("me", () => p.use("user").me());
  await attempt("dotdot", () => p.use("db").get("../x"));
  await attempt("private", () => p.use("db").get("_hidden/x"));
  await attempt("foreign", () => p.use("db").get("users/someone-else/x"));
  await attempt("set", () => p.use("db").set("notes/e29", { v: 1 }));
  await attempt("get", () => p.use("db").get("notes/e29"));
  const who = out.me && out.me.ok && out.me.ok.isOwner ? "owner" : "viewer";
  await attempt("rename", () => p.use("artifact").rename("renamed by " + who));
  document.body.dataset.result = JSON.stringify(out);
})();
</script></body>`;
            const id = yield* makeArtifact(world, "page", { "index.html": PAGE });
            yield* grantRole(world, id, "viewer", "viewer");

            const run = (role: "owner" | "viewer") =>
              Effect.scoped(
                Effect.gen(function* () {
                  const context = yield* openSignedInContext(browser, world, role);
                  return yield* Effect.promise(() => driveBridge(context, world, id));
                }),
              );

            const owner = yield* run("owner");
            const viewer = yield* run("viewer");

            for (const seen of [owner, viewer]) {
              assert.isTrue(seen.result.frozen);
              assert.isTrue(seen.result.hidden);
              assert.isTrue(seen.result.aliases);
              assert.isTrue(seen.result.locked);
              assert.strictEqual(seen.result.unknownCap, 0);
              for (const name of ["sys", "user", "db", "artifact", "comment"]) {
                assert.include(seen.result.caps.ok, name);
              }
              assert.include(seen.result.dotdot.err, "bad path");
              assert.include(seen.result.private.err, "bad path");
              assert.include(seen.result.foreign.err, "private path");
              assert.deepEqual(seen.isolation, {
                parent: "SecurityError",
                cookie: "SecurityError",
                storage: "SecurityError",
              });
              // The bridge still answers after the hostile messages, with the same identity.
              assert.deepEqual(seen.again, seen.result.me.ok);
            }

            // The owner may write; the viewer is held to read-only.
            assert.isTrue(owner.result.me.ok.isOwner);
            assert.isTrue(owner.result.me.ok.canEdit);
            assert.isUndefined(owner.result.set.err, JSON.stringify(owner.result.set));
            assert.include(JSON.stringify(owner.result.get.ok), '"v":1');
            assert.isFalse(viewer.result.me.ok.isOwner);
            assert.isFalse(viewer.result.me.ok.canEdit);
            assert.isFalse(viewer.result.me.ok.canInteract);
            assert.include(viewer.result.set.err, "read-only");
            assert.include(viewer.result.rename.err, "read-only");
            // The viewer reads what the owner wrote through the same bridge.
            assert.include(JSON.stringify(viewer.result.get.ok), '"v":1');
            // And the server agrees: the owner's rename stands and the viewer's never landed.
            const stored = yield* e2eApi(world, "owner", `/api/a/${id}`);
            assert.strictEqual(stored.body["artifact"].title, "renamed by owner");
            const viewerWrite = yield* e2eApi(world, "viewer", `/api/a/${id}/d/notes/e29`, {
              method: "PUT",
              json: { v: 2 },
            });
            assert.strictEqual(viewerWrite.status, 403);
          }),
        ),
      { timeout: 90_000 },
    );
  });
});
