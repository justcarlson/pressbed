/**
 * The seeded fixture server. It boots `@pressbed/server` in this process on a free loopback port,
 * over a temporary SQLite store, and fills the store with 24 synthetic drafts. Every name, email,
 * title and commit is made up, so a screenshot of this server is safe to publish.
 *
 * The drafts cover the shapes that the UI audit needs: 0, 2 and 6 tags; short and 88 character
 * titles; with and without a description; four favorites; two five-version living drafts (one
 * with git metadata, one with none); shared drafts with workspace, person and group grants; and
 * archived and disabled drafts.
 *
 * `startSeeded` also signs in over HTTP and returns three session cookies: one for the account that
 * owns the drafts, one for a new account with no drafts and one for the media library (`library.ts`).
 */
/* oxlint-disable executor/no-unknown-error-message, executor/no-redundant-primitive-cast, executor/no-effect-escape-hatch -- node:http and node:net boundary (socket error text, header arrays); a store failure while it seeds fixtures is a defect of the fixture, not a typed error */
import { NodeServices } from "@effect/platform-node";
import { Oidc } from "@pressbed/core";
import { AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { MissLimiter, PreviewCard, RateLimiter, Store, loadConfig, serve } from "@pressbed/server";
import { Clock, Effect, Exit, Layer, Schema, Scope } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedLibrary } from "./library.ts";
import type { LibraryIds } from "./library.ts";

export class SeedError extends Schema.TaggedError<SeedError>()("SeedError", {
  message: Schema.String,
}) {}

export interface SessionCookie {
  readonly name: string;
  readonly value: string;
}

export interface SeededIds {
  /** The five-version living draft with git metadata and a 63951 byte latest version. */
  readonly livingWithGit: string;
  /** The five-version living draft with no git or ref metadata. */
  readonly livingWithoutGit: string;
  /** A draft with workspace, person and group grants. */
  readonly shared: string;
  readonly favorites: ReadonlyArray<string>;
  readonly archived: ReadonlyArray<string>;
  readonly disabled: string;
  readonly all: ReadonlyArray<string>;
}

export interface SeededServer {
  readonly baseUrl: string;
  readonly token: string;
  readonly ownerCookie: SessionCookie;
  readonly emptyCookie: SessionCookie;
  /** The account that owns the media library: video, pictures, a ZIP, sites and the trash. */
  readonly libraryCookie: SessionCookie;
  readonly ids: SeededIds;
  readonly library: LibraryIds;
  readonly dataDir: string;
}

/** The size of the latest living-with-git version, in bytes. It is a regression probe: a raw `63951 bytes` must read `62.5 KB`. */
export const PROBE_BYTES = 63_951;
export const DRAFT_COUNT = 24;
export const LONG_TITLE =
  "Quarterly platform reliability and incident response review for the shared infrastructure teams";

interface Grant {
  readonly type: "email" | "group" | "workspace";
  readonly value: string;
  readonly role: "viewer" | "editor";
}

interface DraftSpec {
  readonly title: string;
  readonly tags: ReadonlyArray<string>;
  readonly description?: string;
  readonly versions: number;
  readonly git?: boolean;
  readonly favorite?: boolean;
  readonly archived?: boolean;
  readonly disabled?: boolean;
  readonly grants?: ReadonlyArray<Grant>;
  readonly visibility?: "private" | "workspace";
}

const TAG_POOL = [
  "design-ops",
  "platform",
  "q4",
  "review",
  "infra",
  "launch",
  "research",
  "onboarding",
] as const;

const TITLES: ReadonlyArray<string> = [
  "Platform reliability review",
  "Design system audit",
  "Launch checklist",
  "Onboarding flow notes",
  "Incident 214 retrospective",
  "Billing migration plan",
  "Search relevance study",
  "Mobile nav prototype",
  "Q4 roadmap",
  "API deprecation guide",
  "Accessibility sweep",
  "Dashboard density experiments",
  "Release train calendar",
  "Support macros draft",
  "Data retention policy",
  "Pricing page copy",
  "Latency budget",
  "Hiring panel rubric",
  "Customer interview synthesis",
  "Keyboard shortcut map",
  "Archived spike: edge cache",
  "Archived spike: queue sizing",
  "Disabled draft: legacy export",
  LONG_TITLE,
];

const DESCRIPTIONS: ReadonlyArray<string> = [
  "A walkthrough that Alex Chen prepared for the platform sync.",
  "Notes from Sam Patel on the open questions and the next steps.",
  "Morgan Lee's summary of what changed and why it matters for Design Ops.",
  "Draft for the Platform Team. Comments welcome before Friday.",
];

const tagsFor = (index: number): ReadonlyArray<string> => {
  const count = [0, 2, 6][index % 3] ?? 0;
  return Array.from(
    { length: count },
    (_, offset) => TAG_POOL[(index + offset) % TAG_POOL.length] ?? "q4",
  );
};

const SHARED_GRANTS: ReadonlyArray<Grant> = [
  { type: "workspace", value: "design-ops", role: "viewer" },
  { type: "email", value: "sam.patel@example.com", role: "editor" },
  { type: "group", value: "platform-team", role: "viewer" },
];

const FAVORITE_INDEXES = new Set([2, 7, 12, 19]);
const ARCHIVED_INDEXES = new Set([20, 21]);
const SHARED_INDEX = 3;
const GIT_INDEX = 0;
const NO_GIT_INDEX = 1;
const DISABLED_INDEX = 22;

export const draftSpecs: ReadonlyArray<DraftSpec> = TITLES.map((title, index) => {
  const description = index % 2 === 0 ? DESCRIPTIONS[(index / 2) % DESCRIPTIONS.length] : undefined;
  return {
    title,
    tags: tagsFor(index),
    ...(description === undefined ? {} : { description }),
    versions:
      index === GIT_INDEX || index === NO_GIT_INDEX ? 5 : index === 5 ? 3 : index === 9 ? 2 : 1,
    ...(index === GIT_INDEX ? { git: true } : {}),
    ...(FAVORITE_INDEXES.has(index) ? { favorite: true } : {}),
    ...(ARCHIVED_INDEXES.has(index) ? { archived: true } : {}),
    ...(index === DISABLED_INDEX ? { disabled: true } : {}),
    ...(index === SHARED_INDEX
      ? { grants: SHARED_GRANTS, visibility: "workspace" as const }
      : index === 8
        ? { grants: [SHARED_GRANTS[1] as Grant] }
        : index === 15
          ? { grants: [SHARED_GRANTS[2] as Grant] }
          : {}),
  };
});

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long ago each draft was last updated, newest first. The spread gives the dashboard a real
 * mix of ages (2m, 18m, 1h, 4h, Yesterday, 3d, 1w, 2w) instead of 24 rows that all read "now".
 */
const AGES_MS: ReadonlyArray<number> = [
  2 * MINUTE_MS,
  18 * MINUTE_MS,
  47 * MINUTE_MS,
  1 * HOUR_MS + 5 * MINUTE_MS,
  2 * HOUR_MS + 30 * MINUTE_MS,
  4 * HOUR_MS,
  7 * HOUR_MS,
  11 * HOUR_MS,
  DAY_MS + 3 * HOUR_MS,
  DAY_MS + 9 * HOUR_MS,
  2 * DAY_MS + 4 * HOUR_MS,
  3 * DAY_MS,
  4 * DAY_MS + 6 * HOUR_MS,
  5 * DAY_MS,
  6 * DAY_MS + 2 * HOUR_MS,
  7 * DAY_MS + 3 * HOUR_MS,
  9 * DAY_MS,
  11 * DAY_MS,
  12 * DAY_MS + 5 * HOUR_MS,
  14 * DAY_MS,
  17 * DAY_MS,
  21 * DAY_MS,
  26 * DAY_MS,
  33 * DAY_MS,
];

/** Each earlier version of a draft is this much older than the next one. */
const VERSION_STEP_MS = 6 * HOUR_MS;

/** A clock that reads `offsetMs` in the past. The store stamps rows with it while it seeds. */
const pastClock = (clock: Clock.Clock, offsetMs: number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() - offsetMs,
  currentTimeMillis: Effect.map(clock.currentTimeMillis, (millis) => millis - offsetMs),
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() - BigInt(offsetMs) * 1_000_000n,
  currentTimeNanos: Effect.map(
    clock.currentTimeNanos,
    (nanos) => nanos - BigInt(offsetMs) * 1_000_000n,
  ),
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  sleep: (duration) => clock.sleep(duration),
});

/** Run `effect` as if it were `offsetMs` ago. */
const inThePast = <A, E, R>(offsetMs: number, effect: Effect.Effect<A, E, R>) =>
  Clock.clockWith((clock) =>
    effect.pipe(Effect.provideService(Clock.Clock, pastClock(clock, offsetMs))),
  );

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** One static page. `padTo` pads the page with an HTML comment to exactly that many bytes. */
export const pageHtml = (title: string, version: number, padTo?: number): string => {
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>`;
  const body = `<body><h1>${escapeHtml(title)}</h1><p>Version ${version}. This page is synthetic fixture content.</p><ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul></body></html>`;
  const base = head + body;
  if (padTo === undefined) {
    return `${base}<!-- v${version} ${"x".repeat(200 * version)} -->`;
  }
  // `<!--` and `-->` take 7 bytes. The page is ASCII, so one character is one byte.
  return `${base}<!--${"x".repeat(Math.max(0, padTo - Buffer.byteLength(base) - 7))}-->`;
};

const gitMetadata = (version: number) => ({
  repoHost: "github.com",
  repoOrg: "example-org",
  repoName: "platform-docs",
  gitBranch: version < 5 ? "feature/reliability-review" : "main",
  gitCommitSha:
    `${(0xa1b2c3d + version * 0x1111).toString(16)}4e5f6a7b8c9d0e1f2a3b4c5d6e7f80910`.slice(0, 40),
  gitCommitSubject: `Update reliability review (revision ${version})`,
  gitDirty: false,
  ciActor: "alex-chen",
  ciProvider: "github-actions",
  cliVersion: "0.6.0",
});

const freePort: Effect.Effect<number, SeedError> = Effect.callback((resume) => {
  const probe = createServer();
  probe.once("error", (error) => {
    resume(Effect.fail(new SeedError({ message: `no free port: ${error.message}` })));
  });
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    probe.close(() => resume(Effect.succeed(port)));
  });
});

interface HttpReply {
  readonly status: number;
  readonly setCookies: ReadonlyArray<string>;
  readonly body: string;
}

const http = (
  baseUrl: string,
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string,
): Effect.Effect<HttpReply, SeedError> =>
  Effect.callback((resume) => {
    const url = new URL(path, baseUrl);
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { "Content-Length": String(Buffer.byteLength(body)) }),
        },
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resume(
            Effect.succeed({
              status: response.statusCode ?? 0,
              setCookies: response.headers["set-cookie"] ?? [],
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        });
      },
    );
    req.once("error", (error) => {
      resume(Effect.fail(new SeedError({ message: `${method} ${path}: ${error.message}` })));
    });
    req.end(body);
  });

const cookiePair = (setCookie: string): SessionCookie => {
  const first = setCookie.split(";")[0] ?? "";
  const equals = first.indexOf("=");
  return { name: first.slice(0, equals), value: first.slice(equals + 1) };
};

/** Sign in with an API token, the way the sign-in form does, and return the session cookie. */
const signIn = (baseUrl: string, token: string): Effect.Effect<SessionCookie, SeedError> =>
  Effect.gen(function* () {
    const page = yield* http(baseUrl, "GET", "/auth/sign-in");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1];
    const login = page.setCookies
      .map(cookiePair)
      .find((cookie) => cookie.name === "tailplan_login");
    if (csrf === undefined || login === undefined) {
      return yield* new SeedError({ message: "The sign-in page has no csrf field or cookie." });
    }
    const form = new URLSearchParams({ csrf, token, next: "/dashboard" }).toString();
    const reply = yield* http(
      baseUrl,
      "POST",
      "/auth/sign-in",
      {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: `${login.name}=${login.value}`,
      },
      form,
    );
    const session = reply.setCookies
      .map(cookiePair)
      .find((cookie) => cookie.name !== "tailplan_login" && cookie.value !== "");
    if (session === undefined) {
      return yield* new SeedError({ message: `Sign-in failed with status ${reply.status}.` });
    }
    return session;
  });

const tempDirectory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-evals-ui-"))),
  (dir) =>
    Effect.sync(() => {
      rmSync(dir, { recursive: true, force: true });
    }),
);

/** Boot the server, seed it, sign in twice. The scope's finalizers stop the server and delete the data. */
export const startSeeded: Effect.Effect<SeededServer, SeedError, Scope.Scope> = Effect.gen(
  function* () {
    const dir = yield* tempDirectory;
    const tokenFile = join(dir, "token");
    const dataDir = join(dir, "data");
    mkdirSync(dir, { recursive: true });
    const token = "evals-ui-bootstrap-token-0123456789";
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    const port = yield* freePort;
    const sitePort = yield* freePort;

    const config = yield* loadConfig([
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
      // The cookie-less listener that serves a site, so the viewer can frame a live preview.
      "--site-host",
      "127.0.0.1",
      "--site-port",
      String(sitePort),
      "--site-base-url",
      `http://127.0.0.1:${sitePort}`,
    ]).pipe(
      Effect.provide(NodeServices.layer),
      Effect.mapError((error) => new SeedError({ message: error.message })),
    );

    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
    const audit = auditLayer({ release: "evals-ui", hmacKey: "evals-ui-hmac-key" }).pipe(
      Layer.provide(sink),
    );
    const base = Layer.mergeAll(audit, NodeServices.layer);
    const store = Store.layer(dataDir).pipe(Layer.provide(base));
    // The server asks for an `OidcClient`; no OIDC flag is set, so the layer is empty.
    const oidc = config.oidc === undefined ? Layer.empty : Oidc.OidcClient.layerNode(config.oidc);
    const services = yield* Layer.build(
      Layer.mergeAll(base, store, RateLimiter.layer, MissLimiter.layer, PreviewCard.layer, oidc),
    ).pipe(Effect.mapError((error) => new SeedError({ message: error.message })));

    yield* serve(config).pipe(
      Effect.provideContext(services),
      Effect.mapError((error) => new SeedError({ message: error.message })),
    );
    const baseUrl = `http://127.0.0.1:${port}`;

    const seeded = yield* seedStore(baseUrl).pipe(Effect.provideContext(services));
    const ownerCookie = yield* signIn(baseUrl, token);
    const emptyCookie = yield* signIn(baseUrl, seeded.emptyKey);
    const libraryCookie = yield* signIn(baseUrl, seeded.library.signInKey);
    return {
      baseUrl,
      token,
      ownerCookie,
      emptyCookie,
      libraryCookie,
      ids: seeded.ids,
      library: seeded.library.ids,
      dataDir,
    };
  },
);

/** Fill the store. A failure here is a bug in the fixture, so a store error is a defect. */
const seedStore = (baseUrl: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const owner = "local";
    const ids: Array<string> = [];
    for (const [index, spec] of draftSpecs.entries()) {
      let draftId: string | undefined;
      for (let version = 1; version <= spec.versions; version += 1) {
        const last = version === spec.versions;
        const html = pageHtml(
          spec.title,
          version,
          index === GIT_INDEX && last ? PROBE_BYTES : undefined,
        );
        const age = (AGES_MS[index] ?? 0) + (spec.versions - version) * VERSION_STEP_MS;
        const stored = yield* inThePast(
          age,
          store.upsert({
            html,
            baseUrl,
            accountId: owner,
            draftId: draftId ?? null,
            description: spec.description ?? null,
            ...(spec.git === true ? { metadata: gitMetadata(version) } : {}),
            tags: spec.tags,
            ...(spec.visibility === undefined ? {} : { visibility: spec.visibility }),
          }),
        ).pipe(Effect.orDie);
        draftId = String(stored["draftId"]);
      }
      if (draftId === undefined) {
        return yield* Effect.die(`No draft was stored for ${spec.title}.`);
      }
      const id = draftId;
      yield* inThePast(
        AGES_MS[index] ?? 0,
        Effect.gen(function* () {
          if (spec.favorite === true) {
            yield* store.setFavorite(owner, id, true);
          }
          for (const grant of spec.grants ?? []) {
            yield* store.addGrant(id, grant.type, grant.value, grant.role, owner);
          }
          if (spec.archived === true) {
            yield* store.setArchived(owner, id, true);
          }
          if (spec.disabled === true) {
            yield* store.changeDraft(owner, id, "disable", "Disabled by Design Ops.");
          }
        }),
      ).pipe(Effect.orDie);
      ids.push(id);
    }
    const at = (index: number): string => ids[index] ?? "";
    // Audit rows for the detail page of the git draft.
    for (const event of ["draft.upload", "draft.share", "draft.view"]) {
      yield* store
        .audit({
          event,
          targetType: "draft",
          targetId: at(GIT_INDEX),
          detail: { actor: "Alex Chen" },
        })
        .pipe(Effect.orDie);
    }
    yield* store.ensureAccount("empty-account", "Casey Rivera").pipe(Effect.orDie);
    const key = yield* store
      .createKey("empty-account", "Evals empty account key")
      .pipe(Effect.orDie);
    // The owner keeps the dense list (rows, plumb line, row menu); the library account shows cards.
    yield* store.setPrefs(owner, { layout: "list" }).pipe(Effect.orDie);
    const library = yield* seedLibrary(baseUrl, inThePast);
    return {
      emptyKey: String(key["token"]),
      library,
      ids: {
        livingWithGit: at(GIT_INDEX),
        livingWithoutGit: at(NO_GIT_INDEX),
        shared: at(SHARED_INDEX),
        favorites: [...FAVORITE_INDEXES].map(at),
        archived: [...ARCHIVED_INDEXES].map(at),
        disabled: at(DISABLED_INDEX),
        all: ids,
      } satisfies SeededIds,
    };
  });

/** The same server for a script that is not written in Effect: `stop()` closes it. */
export const startSeededAsync = async (): Promise<{
  readonly server: SeededServer;
  readonly stop: () => Promise<void>;
}> => {
  const scope = Effect.runSync(Scope.make());
  const server = await Effect.runPromise(startSeeded.pipe(Scope.provide(scope)));
  const stop = async (): Promise<void> => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  };
  return { server, stop };
};
