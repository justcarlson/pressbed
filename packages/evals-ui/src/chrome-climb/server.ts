/**
 * The fixture server of the chrome hill-climb. It reuses the button evaluator's server (a child
 * process over the seeded data directory, so a candidate checkout boots like this one) and adds:
 *
 * - a `library` session: the media library with cards and one processing upload;
 * - a `stress` account of 112 drafts with 120 character titles and tags, for 3-digit counts;
 * - an optional second server with an RBAC policy, so the owner session cannot publish (reader).
 *
 * All content is synthetic.
 */
/* oxlint-disable executor/no-error-constructor, executor/no-instanceof-error, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-try-catch-or-throw -- child process boundary */
import { NodeServices } from "@effect/platform-node";
import { AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { Store } from "@pressbed/server";
import { Effect, Layer, Scope } from "effect";
import { join, resolve } from "node:path";
import {
  startButtonEvalServer,
  ButtonSeedError,
  freePort,
  signIn,
  spawnServer,
  waitHealthy,
} from "../buttons/seed-extra.ts";
import { REPO_ROOT } from "../files.ts";
import { LIBRARY_ACCOUNT } from "../library.ts";
import { pageHtml } from "../seed.ts";
import type { SessionCookie } from "../seed.ts";

export interface ChromeServer {
  readonly baseUrl: string;
  readonly ownerCookie: SessionCookie;
  readonly emptyCookie: SessionCookie;
  /** A reader: the account that the button evaluator shares one draft with. */
  readonly viewerCookie: SessionCookie;
  readonly libraryCookie: SessionCookie;
  /** 112 drafts with 120 character titles in the list layout: 3-digit counts. */
  readonly stressCookie: SessionCookie;
  /** The same long titles in the grid layout. */
  readonly stressGridCookie: SessionCookie;
  /** An account that only the live theme toggle test may use: the toggle saves the theme. */
  readonly themeCookie: SessionCookie;
  /** An account that the end-to-end flows may change: layout, favorites. */
  readonly flowsCookie: SessionCookie;
  /** A second server over the same data where the owner session has no publish right. */
  readonly readerBaseUrl: string | undefined;
}

export interface ChromeServerOptions {
  readonly candidateDir?: string | undefined;
  readonly reader: boolean;
}

export const STRESS_DRAFTS = 112;
const TITLE_CHARS = 120;
const TAGS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];

/** A title of exactly 120 characters, so a row or card has to truncate or wrap it. */
export const stressTitle = (index: number): string => {
  const head = `Stress draft ${String(index).padStart(3, "0")} `;
  const filler = "with an unreasonably long synthetic title that must stay inside its box ";
  return `${head}${filler.repeat(3)}`.slice(0, TITLE_CHARS).trimEnd().padEnd(TITLE_CHARS, "x");
};

interface AccountSpec {
  readonly id: string;
  readonly label: string;
  readonly layout: "list" | "grid";
  readonly drafts: number;
  readonly longTitles: boolean;
  /** Every n-th draft is a favorite; zero for none. */
  readonly favoriteEvery: number;
}

const ACCOUNTS = [
  {
    id: "stress",
    label: "Stress Example",
    layout: "list",
    drafts: STRESS_DRAFTS,
    longTitles: true,
    favoriteEvery: 9,
  },
  {
    id: "stressgrid",
    label: "Stress Grid Example",
    layout: "grid",
    drafts: 30,
    longTitles: true,
    favoriteEvery: 0,
  },
  {
    id: "themer",
    label: "Theme Example",
    layout: "list",
    drafts: 6,
    longTitles: false,
    favoriteEvery: 0,
  },
  {
    id: "flows",
    label: "Flows Example",
    layout: "list",
    drafts: 14,
    longTitles: false,
    favoriteEvery: 0,
  },
] as const satisfies ReadonlyArray<AccountSpec>;

type AccountId = (typeof ACCOUNTS)[number]["id"];

const addExtras = (dataDir: string, baseUrl: string) =>
  Effect.gen(function* () {
    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
    const audit = auditLayer({ release: "evals-ui-chrome", hmacKey: "evals-ui-hmac-key" }).pipe(
      Layer.provide(sink),
    );
    const base = Layer.mergeAll(audit, NodeServices.layer);
    const services = yield* Layer.build(
      Layer.mergeAll(base, Store.layer(dataDir).pipe(Layer.provide(base))),
    );
    return yield* Effect.gen(function* () {
      const store = yield* Store;
      const library = yield* store
        .createKey(LIBRARY_ACCOUNT, "Chrome climb library key", undefined, "rw")
        .pipe(Effect.orDie);
      const tokens: Partial<Record<AccountId, string>> = {};
      for (const account of ACCOUNTS) {
        yield* store.ensureAccount(account.id, account.label).pipe(Effect.orDie);
        const key = yield* store
          .createKey(account.id, `Chrome climb ${account.id} key`)
          .pipe(Effect.orDie);
        tokens[account.id] = String(key["token"]);
        yield* store.setPrefs(account.id, { layout: account.layout }).pipe(Effect.orDie);
        for (let index = 0; index < account.drafts; index += 1) {
          const title = account.longTitles ? stressTitle(index) : `Flow draft ${index + 1}`;
          const stored = yield* store
            .upsert({
              html: pageHtml(title, 1),
              baseUrl,
              accountId: account.id,
              draftId: null,
              description: null,
              tags: [
                TAGS[index % TAGS.length] ?? "alpha",
                TAGS[(index + 3) % TAGS.length] ?? "echo",
              ],
            })
            .pipe(Effect.orDie);
          if (account.favoriteEvery > 0 && index % account.favoriteEvery === 0) {
            yield* store
              .setFavorite(account.id, String(stored["draftId"]), true)
              .pipe(Effect.orDie);
          }
        }
      }
      return { libraryToken: String(library["token"]), tokens };
    }).pipe(Effect.provideContext(services));
  });

/** Boot the fixture. The scope's finalizers stop every child and delete the data. */
export const startChromeServer = (
  options: ChromeServerOptions,
): Effect.Effect<ChromeServer, ButtonSeedError, Scope.Scope> =>
  Effect.gen(function* () {
    const dir = resolve(options.candidateDir ?? REPO_ROOT);
    const server = yield* startButtonEvalServer({ candidateDir: dir });
    const extras = yield* addExtras(server.dataDir, server.baseUrl).pipe(
      Effect.mapError((error) => new ButtonSeedError({ message: `extras: ${error.message}` })),
    );
    const libraryCookie = yield* signIn(server.baseUrl, extras.libraryToken);
    const cookieOf = (id: AccountId) => signIn(server.baseUrl, extras.tokens[id] ?? "");
    const stressCookie = yield* cookieOf("stress");
    const stressGridCookie = yield* cookieOf("stressgrid");
    const themeCookie = yield* cookieOf("themer");
    const flowsCookie = yield* cookieOf("flows");
    let readerBaseUrl: string | undefined;
    if (options.reader) {
      const port = yield* freePort;
      const child = yield* spawnServer(
        dir,
        server.dataDir,
        join(server.dataDir, "..", "token"),
        port,
        {
          PRESSBED_VIEWER_EMAILS: "reader@example.com",
        },
      );
      readerBaseUrl = `http://127.0.0.1:${port}`;
      yield* waitHealthy(readerBaseUrl, child);
    }
    return {
      baseUrl: server.baseUrl,
      ownerCookie: server.ownerCookie,
      emptyCookie: server.emptyCookie,
      viewerCookie: server.viewerCookie,
      libraryCookie,
      stressCookie,
      stressGridCookie,
      themeCookie,
      flowsCookie,
      readerBaseUrl,
    };
  });
