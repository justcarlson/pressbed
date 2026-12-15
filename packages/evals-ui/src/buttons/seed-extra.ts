/**
 * The seeded fixture server of the button evaluator. It reuses `startSeeded` (24 drafts, owner and
 * empty accounts) and adds what the button surfaces need: a third account with its own session, a
 * responsive draft that renders the reader bar in both modes, an API key to revoke and a pending
 * device code to approve or deny.
 *
 * The server that the browser talks to is always a child process, `node <dir>/packages/server/src/
 * main.ts`, over the seeded data directory. A candidate checkout and this checkout boot the same
 * way, so a Dev run and a Holdout run measure the same thing.
 */
/* oxlint-disable executor/no-error-constructor, executor/no-instanceof-error, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-raw-fetch, executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-redundant-primitive-cast -- child process, socket and fetch boundary */
import { NodeServices } from "@effect/platform-node";
import { AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { Store } from "@pressbed/server";
import { Effect, Layer, Schema, Scope } from "effect";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../files.ts";
import { startSeeded } from "../seed.ts";
import type { SeededIds, SessionCookie } from "../seed.ts";

export class ButtonSeedError extends Schema.TaggedError<ButtonSeedError>()("ButtonSeedError", {
  message: Schema.String,
}) {}

export interface ButtonEvalServer {
  readonly baseUrl: string;
  readonly ownerCookie: SessionCookie;
  readonly emptyCookie: SessionCookie;
  readonly viewerCookie: SessionCookie;
  readonly ids: SeededIds & {
    /** A published draft with a responsive viewport meta, shared with the viewer. */
    readonly responsive: string;
  };
  /** The user code of a pending device login: `/cli/activate?code=...`. */
  readonly pendingCode: string;
  readonly dataDir: string;
}

export interface ButtonEvalServerOptions {
  /** A checkout to boot. The default is this checkout. */
  readonly candidateDir?: string | undefined;
}

const RESPONSIVE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
  '<meta name="color-scheme" content="light dark">' +
  "<title>Responsive reader fixture</title>" +
  "<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px;max-width:720px;margin-inline:auto}" +
  "h1{font-size:28px;margin:0 0 12px}p{color:#52525b}@media(prefers-color-scheme:dark){body{background:#0b0b0d;color:#ededed}p{color:#a1a1aa}}</style>" +
  "</head><body><h1>Responsive reader fixture</h1>" +
  "<p>This page is synthetic fixture content with a viewport meta and a color scheme.</p>" +
  "<ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul></body></html>";

export const freePort: Effect.Effect<number, ButtonSeedError> = Effect.callback((resume) => {
  const probe = createServer();
  probe.once("error", (error) => {
    resume(Effect.fail(new ButtonSeedError({ message: `no free port: ${error.message}` })));
  });
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    probe.close(() => resume(Effect.succeed(port)));
  });
});

const cookiePair = (setCookie: string): SessionCookie => {
  const first = setCookie.split(";")[0] ?? "";
  const equals = first.indexOf("=");
  return { name: first.slice(0, equals), value: first.slice(equals + 1) };
};

/** Sign in with an API token over HTTP, the way the sign-in form does. */
export const signIn = (
  baseUrl: string,
  token: string,
): Effect.Effect<SessionCookie, ButtonSeedError> =>
  Effect.tryPromise({
    try: async (): Promise<SessionCookie> => {
      const page = await fetch(`${baseUrl}/auth/sign-in`);
      const html = await page.text();
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
      const login = page.headers
        .getSetCookie()
        .map(cookiePair)
        .find((cookie) => cookie.name === "tailplan_login");
      if (csrf === undefined || login === undefined) {
        throw new Error("The sign-in page has no csrf field or cookie.");
      }
      const reply = await fetch(`${baseUrl}/auth/sign-in`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${login.name}=${login.value}`,
        },
        body: new URLSearchParams({ csrf, token, next: "/dashboard" }).toString(),
      });
      const session = reply.headers
        .getSetCookie()
        .map(cookiePair)
        .find((cookie) => cookie.name !== "tailplan_login" && cookie.value !== "");
      if (session === undefined) {
        throw new Error(`Sign-in failed with status ${reply.status}.`);
      }
      return session;
    },
    catch: (cause) =>
      new ButtonSeedError({
        message: `sign-in: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

export const waitHealthy = (
  baseUrl: string,
  child: ChildProcess,
): Effect.Effect<void, ButtonSeedError> =>
  Effect.tryPromise({
    try: async (): Promise<void> => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`The server exited with code ${child.exitCode}.`);
        }
        const ok = await fetch(`${baseUrl}/healthz`).then(
          (response) => response.status === 200,
          () => false,
        );
        if (ok) {
          return;
        }
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error("The server never answered /healthz.");
    },
    catch: (cause) =>
      new ButtonSeedError({
        message: `healthz: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

/** Start `main.ts` of `dir` over `dataDir`. The finalizer stops it. */
export const spawnServer = (
  dir: string,
  dataDir: string,
  tokenFile: string,
  port: number,
  env: Readonly<Record<string, string>> = {},
): Effect.Effect<ChildProcess, ButtonSeedError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() =>
      spawn(
        process.execPath,
        [
          join(dir, "packages", "server", "src", "main.ts"),
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--data-dir",
          dataDir,
          "--token-file",
          tokenFile,
          "--upload-ip-limit",
          "100000",
          "--upload-key-limit",
          "100000",
          "--viewer-404-limit",
          "100000",
        ],
        { cwd: dir, stdio: "ignore", env: { ...process.env, ...env } },
      ),
    ),
    (child) =>
      Effect.promise(
        () =>
          new Promise<void>((done) => {
            if (child.exitCode !== null) {
              done();
              return;
            }
            child.once("exit", () => done());
            child.kill("SIGTERM");
            setTimeout(() => {
              child.kill("SIGKILL");
            }, 3_000).unref();
          }),
      ),
  );

/**
 * Add the button fixtures to a seeded data directory, through a second store handle on the same
 * SQLite file. Returns the responsive draft, three tokens and the pending user code.
 */
const addExtras = (dataDir: string, baseUrl: string) =>
  Effect.gen(function* () {
    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
    const audit = auditLayer({ release: "evals-ui-buttons", hmacKey: "evals-ui-hmac-key" }).pipe(
      Layer.provide(sink),
    );
    const base = Layer.mergeAll(audit, NodeServices.layer);
    const services = yield* Layer.build(
      Layer.mergeAll(base, Store.layer(dataDir).pipe(Layer.provide(base))),
    );
    return yield* Effect.gen(function* () {
      const store = yield* Store;
      const stored = yield* store
        .upsert({
          html: RESPONSIVE_HTML,
          baseUrl,
          accountId: "local",
          draftId: null,
          description: "A responsive fixture for the reader bar.",
          tags: [],
          visibility: "workspace",
        })
        .pipe(Effect.orDie);
      const responsive = String(stored["draftId"]);
      yield* store.addGrant(responsive, "workspace", "owner", "viewer", "local").pipe(Effect.orDie);
      yield* store.ensureAccount("viewer-account", "Viewer Example").pipe(Effect.orDie);
      const viewerKey = yield* store
        .createKey("viewer-account", "Evals viewer key")
        .pipe(Effect.orDie);
      const emptyKey = yield* store
        .createKey("empty-account", "Evals empty account session key")
        .pipe(Effect.orDie);
      // The owner holds one active API key, so `/cli/auth` shows a Revoke button.
      yield* store.createKey("local", "Evals CLI key").pipe(Effect.orDie);
      const device = yield* store.startDeviceLogin("Evals CLI").pipe(Effect.orDie);
      return {
        responsive,
        viewerToken: String(viewerKey["token"]),
        emptyToken: String(emptyKey["token"]),
        pendingCode: String(device["userCode"]),
      };
    }).pipe(Effect.provideContext(services));
  });

/** Boot the seeded server. The scope's finalizers stop the child and delete the data. */
export const startButtonEvalServer = (
  options: ButtonEvalServerOptions = {},
): Effect.Effect<ButtonEvalServer, ButtonSeedError, Scope.Scope> =>
  Effect.gen(function* () {
    const dir = resolve(options.candidateDir ?? REPO_ROOT);
    const seeded = yield* startSeeded.pipe(
      Effect.mapError((error) => new ButtonSeedError({ message: error.message })),
    );
    const extras = yield* addExtras(seeded.dataDir, seeded.baseUrl).pipe(
      Effect.mapError((error) => new ButtonSeedError({ message: `extras: ${error.message}` })),
    );
    const port = yield* freePort;
    const tokenFile = join(seeded.dataDir, "..", "token");
    const child = yield* spawnServer(dir, seeded.dataDir, tokenFile, port);
    const baseUrl = `http://127.0.0.1:${port}`;
    yield* waitHealthy(baseUrl, child);
    const ownerCookie = yield* signIn(baseUrl, seeded.token);
    const emptyCookie = yield* signIn(baseUrl, extras.emptyToken);
    const viewerCookie = yield* signIn(baseUrl, extras.viewerToken);
    return {
      baseUrl,
      ownerCookie,
      emptyCookie,
      viewerCookie,
      ids: { ...seeded.ids, responsive: extras.responsive },
      pendingCode: extras.pendingCode,
      dataDir: seeded.dataDir,
    };
  });
