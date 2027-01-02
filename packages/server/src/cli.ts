/**
 * The `pressbed-server` program: parse the command line, build the layers, serve until the scope
 * closes. `main.ts` runs it. The `healthcheck` subcommand is a probe for a container HEALTHCHECK.
 */
import { NodeServices } from "@effect/platform-node";
import { Audit, Brand, Oidc } from "@pressbed/core";
import { AuditSink } from "@pressbed/core/audit";
import { Effect, Layer } from "effect";
import { request } from "node:http";
import { MissLimiter, RateLimiter } from "./store/limiters.ts";
import { Store } from "./store/store.ts";
import { RBACPolicy } from "./store/rbac.ts";
import { BOOLEAN_FLAG_NAMES, ConfigError, VALUE_FLAG_NAMES, loadConfig } from "./http/config.ts";
import type { ServerConfig } from "./http/config.ts";
import { PreviewCard } from "./http/preview-card.ts";
import { ListenerError, serve } from "./http/server.ts";
import { runCheckBindings, runLinkPrincipal } from "./link-principal.ts";
import { runReindexHeroes } from "./reindex-heroes.ts";

/** The server version, as `TAILPLAN_VERSION` in the Python server: it is the audit `release`. */
export const RELEASE = "0.15.0";

const DEFAULT_PORT = "9127";
const HEALTHCHECK_TIMEOUT_MS = 3000;

const writeError = (message: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${message}\n`);
  });

/** One `GET /readyz` on loopback: 0 on a 200 reply, else 1. A timeout or a refusal is 1. */
const probeReadyz = (port: number): Effect.Effect<number> =>
  Effect.callback<number>((resume) => {
    const done = (code: number) => resume(Effect.succeed(code));
    const probe = request(
      { host: "127.0.0.1", port, path: "/readyz", method: "GET", timeout: HEALTHCHECK_TIMEOUT_MS },
      (response) => {
        response.resume();
        done(response.statusCode === 200 ? 0 : 1);
      },
    );
    probe.once("timeout", () => {
      probe.destroy();
      done(1);
    });
    probe.once("error", () => done(1));
    probe.end();
    return Effect.sync(() => {
      probe.destroy();
    });
  });

/**
 * `GET http://127.0.0.1:<port>/readyz`: exit 0 on a 200 reply, else 1. The port comes from
 * `PRESSBED_PORT` or `TAILPLAN_PORT` like the server reads it. An empty variable counts as unset.
 * Both names set to different values is a conflict: print it and exit 1. No deprecation warning,
 * because a container probe would repeat it every interval.
 */
export const healthcheck = (environ: NodeJS.ProcessEnv = process.env): Effect.Effect<number> =>
  Brand.resolveEnv("PORT", {
    environ,
    default: DEFAULT_PORT,
    warn: () => Effect.void,
  }).pipe(
    Effect.flatMap((raw) => {
      const port = /^\d+$/.test(raw.trim()) ? Number.parseInt(raw, 10) : Number.NaN;
      return Number.isInteger(port) && port >= 1 && port <= 65_535
        ? probeReadyz(port)
        : Effect.succeed(1);
    }),
    Effect.catchTag("EnvConflictError", (error) => Effect.as(writeError(error.message), 1)),
  );

/** The `--help` text. Every flag also reads `PRESSBED_<NAME>`, or the legacy `TAILPLAN_<NAME>`. */
const helpText = (): string =>
  [
    "usage: pressbed-server [-h] [healthcheck | link-principal ... | reindex-heroes ...] [flags]",
    "",
    "Run the Pressbed server. Each flag also reads PRESSBED_<NAME> from the environment,",
    "and the legacy TAILPLAN_<NAME>, with dashes as underscores.",
    "",
    "  healthcheck   GET http://127.0.0.1:<port>/readyz and exit 0 on a 200 reply",
    "  check-policy --rbac-policy-file PATH   Validate the policy and its grants without starting a server",
    "  check-bindings --rbac-policy-file PATH --data-dir DIR   Check stored identities and ownership read-only",
    "  link-principal  link a new sign-in principal to an account (see link-principal --help)",
    "  reindex-heroes  stamp card images on stored drafts (see reindex-heroes --help)",
    "",
    "flags with a value:",
    ...VALUE_FLAG_NAMES.map((name) => `  --${name} VALUE`),
    "",
    "flags with no value:",
    ...BOOLEAN_FLAG_NAMES.map((name) => `  --${name}`),
    "",
  ].join("\n");

/** Everything the server needs, built from the config. */
const servicesFor = (config: ServerConfig) => {
  const audit = Audit.layerFromEnv(RELEASE).pipe(Layer.provide(AuditSink.layer));
  const base = Layer.mergeAll(audit, NodeServices.layer);
  const store = Store.layer(config.dataDir, config.blobDir).pipe(Layer.provide(base));
  const oidc = config.oidc === undefined ? Layer.empty : Oidc.OidcClient.layerNode(config.oidc);
  const previewCard = PreviewCard.layerWith({ rendererVersion: config.previewRenderer });
  return Layer.mergeAll(base, store, RateLimiter.layer, MissLimiter.layer, previewCard, oidc);
};

/**
 * Run the server. Never returns while the listeners are open: a SIGTERM or SIGINT interrupts it,
 * the scope closes both listeners, and the Store finalizer closes SQLite.
 * Fails with `ConfigError` (usage or refusal) or `ListenerError` (bind failure).
 */
export const run = (
  argv: ReadonlyArray<string>,
): Effect.Effect<void, ConfigError | ListenerError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const config = yield* loadConfig(argv).pipe(Effect.provide(NodeServices.layer));
      const services = yield* Layer.build(servicesFor(config)).pipe(
        // Every start-up layer failure (storage, audit key, OIDC) is a tagged error with a message.
        // oxlint-disable-next-line executor/no-unknown-error-message -- one start-up line on stderr
        Effect.mapError((error) => new ListenerError({ message: error.message })),
      );
      yield* serve(config).pipe(Effect.provideContext(services));
      return yield* Effect.never;
    }),
  );

/**
 * Entry point. Returns the process exit code for `healthcheck`; a normal run ends only by
 * interruption or failure. A failure prints one line to stderr and keeps its exit code.
 */
export const main = (argv: ReadonlyArray<string>): Effect.Effect<number> =>
  argv[0] === "check-bindings"
    ? runCheckBindings(argv.slice(1))
    : argv[0] === "check-policy"
      ? argv.length === 3 && argv[1] === "--rbac-policy-file" && argv[2]?.trim()
        ? RBACPolicy.load(argv[2]).pipe(
            Effect.flatMap((policy) => policy.readGrants()),
            Effect.provide(NodeServices.layer),
            Effect.as(0),
            Effect.catchTag("PolicyLoadError", (error) => Effect.as(writeError(error.message), 1)),
          )
        : Effect.as(writeError("usage: check-policy --rbac-policy-file PATH"), 2)
      : argv[0] === "healthcheck"
        ? healthcheck()
        : argv[0] === "link-principal"
          ? runLinkPrincipal(argv.slice(1), RELEASE)
          : argv[0] === "reindex-heroes"
            ? runReindexHeroes(argv.slice(1), RELEASE)
            : argv.includes("--help") || argv.includes("-h")
              ? Effect.as(
                  Effect.sync(() => {
                    process.stdout.write(helpText());
                  }),
                  0,
                )
              : run(argv).pipe(
                  Effect.map(() => 0),
                  Effect.catchTags({
                    ConfigError: (error) => Effect.as(writeError(error.message), error.exitCode),
                    ListenerError: (error) => Effect.as(writeError(error.message), 1),
                  }),
                );
