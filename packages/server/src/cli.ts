/**
 * The `pressbed-server` program: parse the command line, build the layers, serve until the scope
 * closes. `main.ts` runs it. The `healthcheck` subcommand is a probe for a container HEALTHCHECK.
 */
import { NodeServices } from "@effect/platform-node";
import { Audit, Oidc } from "@pressbed/core";
import { AuditSink } from "@pressbed/core/audit";
import { Effect, Layer } from "effect";
import { request } from "node:http";
import { MissLimiter, RateLimiter } from "./store/limiters.ts";
import { Store } from "./store/store.ts";
import { ConfigError, loadConfig } from "./http/config.ts";
import type { ServerConfig } from "./http/config.ts";
import { ListenerError, serve } from "./http/server.ts";

/** The server version, as `TAILPLAN_VERSION` in the Python server: it is the audit `release`. */
export const RELEASE = "0.6.0";

const DEFAULT_PORT = "9127";
const HEALTHCHECK_TIMEOUT_MS = 3000;

/** `GET http://127.0.0.1:<port>/readyz`: exit 0 on a 200 reply, else 1. */
export const healthcheck = (environ: NodeJS.ProcessEnv = process.env): Effect.Effect<number> =>
  Effect.callback<number>((resume) => {
    // An empty variable counts as unset, like `resolveEnv` in the server.
    const raw =
      [environ["PRESSBED_PORT"], environ["TAILPLAN_PORT"]].find(
        (value) => value !== undefined && value !== "",
      ) ?? DEFAULT_PORT;
    const port = Number.parseInt(raw, 10);
    const done = (code: number) => resume(Effect.succeed(code));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      done(1);
      return;
    }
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

const writeError = (message: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${message}\n`);
  });

/** Everything the server needs, built from the config. */
const servicesFor = (config: ServerConfig) => {
  const audit = Audit.layerFromEnv(RELEASE).pipe(Layer.provide(AuditSink.layer));
  const base = Layer.mergeAll(audit, NodeServices.layer);
  const store = Store.layer(config.dataDir).pipe(Layer.provide(base));
  const oidc = config.oidc === undefined ? Layer.empty : Oidc.OidcClient.layerNode(config.oidc);
  return Layer.mergeAll(base, store, RateLimiter.layer, MissLimiter.layer, oidc);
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
  argv[0] === "healthcheck"
    ? healthcheck()
    : run(argv).pipe(
        Effect.map(() => 0),
        Effect.catchTags({
          ConfigError: (error) => Effect.as(writeError(error.message), error.exitCode),
          ListenerError: (error) => Effect.as(writeError(error.message), 1),
        }),
      );
