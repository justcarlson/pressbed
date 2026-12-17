/**
 * The shared harness of the W12B end-to-end suites. It wraps the black-box support that the server
 * tests already use: a real `main.ts` child process on loopback ports, a fake OpenID Connect
 * provider, and the bundled `pressbed` command run as a real subprocess. On top of that it adds
 * one world with a session for every role, a CLI runner, small artifact helpers and a headless
 * Chromium that is found on the machine and never skipped.
 *
 * Every address is loopback and every account is `@example.test`.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { Scope } from "effect";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext } from "playwright-core";
import { assert } from "@effect/vitest";
import { CLIENT_ID, CLIENT_SECRET, FakeIdp } from "../../../../core/test/support/fake-idp.ts";
import { api, csrfOf, send, startServer, TOKEN } from "../../support/blackbox.ts";
import type { ApiRes, Req, Res, Running, StartError } from "../../support/blackbox.ts";
import { tempDir } from "../../support/harness.ts";

export { api, send, TOKEN };
export type { ApiRes, Req, Res, Running };

/** The folder of the checkout: five levels up from `packages/server/test/e2e-canvi/support`. */
export const REPO = join(import.meta.dirname, "..", "..", "..", "..", "..");
/** The bundled command. */
export const BIN = join(REPO, "npm", "bin", "pressbed.mjs");

// --- Chromium -------------------------------------------------------------------------------

export class ChromiumNotFound extends Schema.TaggedError<ChromiumNotFound>()("ChromiumNotFound", {
  message: Schema.String,
}) {}

const PATH_NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];

const fromPath = (): ReadonlyArray<string> =>
  (process.env["PATH"] ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0)
    .flatMap((dir) => PATH_NAMES.map((name) => join(dir, name)));

/** Playwright's own download: `chrome-linux64` in new releases, `chrome-linux` in old ones. */
const fromPlaywrightCache = (): ReadonlyArray<string> => {
  const root = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name.startsWith("chromium-"))
    .sort()
    .reverse()
    .flatMap((name) =>
      ["chrome-linux64", "chrome-linux"].map((dir) => join(root, name, dir, "chrome")),
    );
};

/**
 * Where Chromium is, in order: `PRESSBED_E2E_CHROMIUM`, `PRESSBED_CHROMIUM`, the `PATH`,
 * `/usr/bin/chromium`, then Playwright's cache. It fails with a clear message and never skips: the
 * JUnit gate rejects a skipped test.
 */
export const findChromium: Effect.Effect<string, ChromiumNotFound> = Effect.suspend(() => {
  const named = [process.env["PRESSBED_E2E_CHROMIUM"], process.env["PRESSBED_CHROMIUM"]].filter(
    (path): path is string => typeof path === "string" && path.length > 0,
  );
  const candidates = [...named, ...fromPath(), "/usr/bin/chromium", ...fromPlaywrightCache()];
  const found = candidates.find((path) => existsSync(path));
  return found === undefined
    ? Effect.fail(
        new ChromiumNotFound({
          message:
            "no Chromium found: set PRESSBED_E2E_CHROMIUM, put chromium on PATH, or run `playwright-core install chromium`",
        }),
      )
    : Effect.succeed(found);
});

/** A headless Chromium that closes with the scope. */
export const launchBrowser: Effect.Effect<Browser, ChromiumNotFound, Scope.Scope> =
  Effect.acquireRelease(
    Effect.flatMap(findChromium, (executablePath) =>
      Effect.promise(() =>
        chromium.launch({
          executablePath,
          headless: true,
          args: ["--no-sandbox", "--disable-dev-shm-usage"],
        }),
      ),
    ),
    (browser) => Effect.promise(() => browser.close()),
  );

// --- The world ------------------------------------------------------------------------------

export type Role = "owner" | "editor" | "commenter" | "viewer" | "stranger";
/** Who sends a request: a role, a key, or nobody. */
export type Who = Role | "anon" | { readonly key: string };

export interface Session {
  readonly role: Role;
  readonly email: string;
  readonly cookie: string;
  readonly csrf: string;
}

export interface E2eWorld {
  readonly server: Running;
  readonly idp: FakeIdp;
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
  readonly sessions: Readonly<Record<Role, Session>>;
  /** API keys by scope. */
  readonly keys: { readonly ro: string; readonly rw: string; readonly node: string };
  /** A private `HOME` for the command. */
  readonly home: string;
  /** The working folder of the command. */
  readonly work: string;
}

const POLICY = JSON.stringify({
  legacy_workspace: "owner",
  default_workspace: "team",
  // Every test account signs in with no workspace. Access to an artifact comes from a grant.
  rules: [{ match: { group: "outsiders" } }],
});

const ROLES: ReadonlyArray<Role> = ["editor", "commenter", "viewer", "stranger"];

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

const html = (server: Running, path: string, extra: Req = {}) =>
  send(server, path, { accept: "text/html", token: null, ...extra });

const sessionPair = (res: Res): string =>
  (res.headers["set-cookie"] ?? "")
    .split(/, (?=[A-Za-z_-]+=)/u)
    .map((line) => line.split(";")[0] ?? "")
    .find((item) => item.startsWith("pressbed_session=") && item.length > 17) ?? "";

const csrfFor = (server: Running, cookie: string) =>
  Effect.map(html(server, "/dashboard", { headers: { Cookie: cookie } }), (page) =>
    csrfOf(page.text),
  );

/** Sign in as the owner with the bootstrap token, as the sign-in form does. */
const signInOwner = (server: Running) =>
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
    const cookie = sessionPair(res);
    assert.isAbove(cookie.length, 20);
    return cookie;
  });

/** Sign in through the fake provider: start, approve, and follow the callback. */
const signInOidc = (server: Running, idp: FakeIdp, role: Role) =>
  Effect.gen(function* () {
    idp.claims = {
      sub: `e2e-${role}`,
      email: `${role}@example.test`,
      email_verified: true,
      name: `E2E ${role}`,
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

const makeSession = (server: Running, role: Role, cookie: string) =>
  Effect.gen(function* () {
    assert.isAbove(cookie.length, 20, `no session for ${role}`);
    return { role, email: `${role}@example.test`, cookie, csrf: yield* csrfFor(server, cookie) };
  });

const makeKey = (server: Running, scope: string) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", { json: { name: `e2e-${scope}`, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["token"]);
  });

/**
 * One isolated server that trusts a fresh fake provider, with a session for the owner, an editor,
 * a commenter, a viewer and a stranger, one API key per scope, and a private home and folder for
 * the command. Everything stops with the scope.
 */
export const createE2eWorld: Effect.Effect<E2eWorld, StartError, Scope.Scope> = Effect.gen(
  function* () {
    const idp = yield* Effect.acquireRelease(
      Effect.promise(() => FakeIdp.start()),
      (started) => Effect.promise(() => started.close()),
    );
    const server = yield* startServer({
      files: {
        "policy.json": POLICY,
        "session-secret": "e2e-session-secret-for-tests-only",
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
    const home = yield* tempDir;
    const work = yield* tempDir;
    const owner = yield* makeSession(server, "owner", yield* signInOwner(server));
    const others: Array<Session> = [];
    for (const role of ROLES) {
      others.push(yield* makeSession(server, role, yield* signInOidc(server, idp, role)));
    }
    const sessions = Object.fromEntries(
      [owner, ...others].map((session) => [session.role, session]),
    ) as Record<Role, Session>;
    const keys = {
      ro: yield* makeKey(server, "ro"),
      rw: yield* makeKey(server, "rw"),
      node: yield* makeKey(server, "node"),
    };
    return { server, idp, origin: `http://127.0.0.1:${server.port}`, sessions, keys, home, work };
  },
);

/** The world as a service, so `it.layer(worldLayer)` shares one server across a suite. */
export class World extends Context.Service<World, E2eWorld>()("pressbed/e2e/World") {}

export const worldLayer: Layer.Layer<World, StartError> = Layer.effect(World, createE2eWorld);

/** The request as `who` sends it. A role other than the owner is a browser session. */
export const asWho = (world: E2eWorld, who: Who, req: Req = {}): Req => {
  if (who === "anon") return { ...req, token: null };
  if (typeof who === "object") return { ...req, token: who.key };
  if (who === "owner") return req;
  const session = world.sessions[who];
  return {
    ...req,
    token: null,
    headers: {
      Cookie: session.cookie,
      "X-CSRF-Token": session.csrf,
      "X-Pressbed": "1",
      "Sec-Fetch-Site": "same-origin",
      Origin: world.origin,
      ...req.headers,
    },
  };
};

/** One raw request as `who`. */
export const e2eSend = (world: E2eWorld, who: Who, path: string, req: Req = {}) =>
  send(world.server, path, asWho(world, who, req));

/** One request as `who`, with the JSON reply decoded. */
export const e2eApi = (world: E2eWorld, who: Who, path: string, req: Req = {}) =>
  api(world.server, path, asWho(world, who, req));

/** Create an artifact and give back its id. */
export const createArtifactViaApi = (
  world: E2eWorld,
  body: Readonly<Record<string, unknown>> = { title: "E2E notes" },
  who: Who = "owner",
) =>
  Effect.gen(function* () {
    const made = yield* e2eApi(world, who, "/api/a", { json: body });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["artifact"].id);
  });

/** Let the owner give `role` on one artifact to the account of `who`. */
export const grantRole = (world: E2eWorld, ref: string, who: Role, role: string) =>
  Effect.gen(function* () {
    const granted = yield* e2eApi(world, "owner", `/api/drafts/${ref}/sharing/grants`, {
      json: { type: "email", value: world.sessions[who].email, role },
    });
    assert.strictEqual(granted.status, 200, JSON.stringify(granted.body));
  });

/** Read one document. The reply carries the `ETag` of its revision. */
export const readDocViaApi = (world: E2eWorld, ref: string, path: string, who: Who = "owner") =>
  e2eApi(world, who, `/api/a/${ref}/d/${path}`);

/** Write one document. `ifMatch` is the revision the caller last saw: `"0"` creates. */
export const writeDocViaApi = (
  world: E2eWorld,
  ref: string,
  path: string,
  data: unknown,
  options: { readonly ifMatch?: string; readonly who?: Who } = {},
) =>
  e2eApi(world, options.who ?? "owner", `/api/a/${ref}/d/${path}`, {
    method: "PUT",
    json: data,
    ...(options.ifMatch === undefined ? {} : { headers: { "If-Match": options.ifMatch } }),
  });

// --- The command ----------------------------------------------------------------------------

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The decoded stdout when it is one JSON document, otherwise `undefined`. */
  // oxlint-disable-next-line typescript/no-explicit-any -- the tests read many shapes
  readonly json: any;
}

export interface CliOptions {
  /** The key the command sends. Default: the bootstrap token. `null` sends none. */
  readonly key?: string | null;
  /** Environment overrides. `null` removes a variable. */
  readonly env?: Readonly<Record<string, string | null>>;
  readonly stdin?: string;
  readonly cwd?: string;
}

const decodeAny = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));

/** Run the bundled `pressbed` command as a real subprocess against the world. */
export const runPressbedCli = (
  world: E2eWorld,
  args: ReadonlyArray<string>,
  options: CliOptions = {},
): Effect.Effect<CliResult> =>
  Effect.callback<CliResult>((resume) => {
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      HOME: world.home,
      USERPROFILE: world.home,
      NO_COLOR: "1",
      LANG: "C.UTF-8",
      PRESSBED_BASE_URL: world.origin,
      ...(options.key === null ? {} : { PRESSBED_API_KEY: options.key ?? TOKEN }),
    };
    for (const [name, value] of Object.entries(options.env ?? {})) {
      if (value === null) delete env[name];
      else env[name] = value;
    }
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: options.cwd ?? world.work,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      resume(
        Effect.succeed({
          code: code ?? -1,
          stdout: out,
          stderr: Buffer.concat(stderr).toString("utf8"),
          json: out.trimStart().startsWith("{") ? decodeAny(out) : undefined,
        }),
      );
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
    return Effect.sync(() => child.kill("SIGKILL"));
  });

// --- The browser ----------------------------------------------------------------------------

/** A browser context that holds the session of `who` (a role other than the owner too). */
export const openSignedInContext = (browser: Browser, world: E2eWorld, who: Role = "owner") =>
  Effect.acquireRelease(
    Effect.promise(async (): Promise<BrowserContext> => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const [name = "", ...rest] = world.sessions[who].cookie.split("=");
      await context.addCookies([{ name, value: rest.join("="), url: world.origin }]);
      return context;
    }),
    (context) => Effect.promise(() => context.close()),
  );
