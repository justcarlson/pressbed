/**
 * `pressbed node start | pair | status`: the agent-delivery node.
 *
 * The node follows Pressbed's event stream with a `node` key. When an editor asks for the agent on
 * a comment, or the owner starts a chat, it launches an idle T3 thread in `approval-required`
 * mode, mints a short turn token for that thread, and sends the prompt. The key never reaches the
 * agent: the agent gets only the turn token, in a file of its own.
 */
import {
  childEnv,
  discoverT3Url,
  makePressbedClient,
  makeT3CliAdapter,
  makeT3HttpAdapter,
  parseTriggerMinRole,
  resolveT3Bin,
  runNode,
  t3Home,
  type T3Adapter,
  type T3HttpAdapter,
} from "@pressbed/node";
import { Effect } from "effect";
import { hostname } from "node:os";
import { choice, flag, isParsed, one, opts, parseArgv } from "./args.ts";
import type { ArgSpec, Parsed } from "./args.ts";
import {
  EXIT_FAILED,
  EXIT_OK,
  configFailure,
  emitJson,
  envVar,
  expandUser,
  failure,
  report,
  rstripSlash,
  usageError,
} from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { baseUrlFor, lookupApiKey, stateDir } from "./state.ts";

const NODE_USAGE = `usage: pressbed node start [options]
       pressbed node pair [options]
       pressbed node status [options]

Run the agent-delivery node on a machine that has T3.

  start    follow Pressbed and start an approval-required T3 thread for each request
  pair     sign in to the local T3 server and store its token
  status   show what the node would use, without starting it

options:
  --base-url URL           the Pressbed server
  --token-file FILE        the node key file (default: the stored key for the server)
  --host NAME              this machine's name in chats (default: the host name)
  --adapter http|cli       drive T3 by its HTTP MCP server (default) or its command line
  --allow-insecure-http    allow a plain http Pressbed URL
  --json                   print JSON

environment:
  PRESSBED_NODE_T3_URL              loopback URL of the T3 server
  PRESSBED_NODE_T3_PROJECT_ID       T3 project for launched threads (default: a scratch workspace)
  PRESSBED_NODE_TRIGGER_MIN_ROLE    lowest role rank that starts a comment turn (default 4)
`;

export const NODE_SPEC: ArgSpec = {
  opts: [
    { names: ["--base-url", "--api-url"], kind: "one" },
    ...opts("flag", "json", "allow-insecure-http"),
    ...opts("one", "token-file", "host"),
    choice("adapter", ["http", "cli"]),
  ],
  positionals: [],
};

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u;

/** The machine name for chats: the flag, else the host name made safe. */
const hostFor = (flagged: string | undefined): Effect.Effect<string, Failure> => {
  if (flagged !== undefined) {
    return HOST_RE.test(flagged)
      ? Effect.succeed(flagged)
      : Effect.fail(configFailure("--host must be letters, digits, dots, dashes or underscores."));
  }
  const cleaned = hostname()
    .replace(/[^A-Za-z0-9._-]/gu, "-")
    .replace(/^[^A-Za-z0-9]+/u, "")
    .slice(0, 63);
  return Effect.succeed(HOST_RE.test(cleaned) ? cleaned : "node");
};

interface Setup {
  readonly base: string;
  readonly key: string;
  readonly host: string;
  readonly minRole: number;
  readonly state: string;
  readonly t3Url: string;
  readonly binaryNote: string;
  readonly adapter: T3HttpAdapter | T3Adapter;
  readonly http: T3HttpAdapter | undefined;
}

const setup = (ctx: Ctx, parsed: Parsed): Effect.Effect<Setup, Failure> =>
  Effect.gen(function* () {
    const base = rstripSlash(
      yield* baseUrlFor(ctx, one(parsed, "base-url"), flag(parsed, "allow-insecure-http")),
    );
    const tokenFile = one(parsed, "token-file");
    const key = yield* lookupApiKey(
      ctx,
      base,
      tokenFile === undefined ? undefined : { tokenPath: expandUser(ctx, tokenFile) },
    );
    const host = yield* hostFor(one(parsed, "host"));
    const role = parseTriggerMinRole((yield* envVar(ctx, "NODE_TRIGGER_MIN_ROLE")) || undefined);
    if (!role.ok) return yield* Effect.fail(configFailure(role.reason));
    const state = stateDir(ctx);
    const binary = resolveT3Bin(t3Home(ctx.env, ctx.home));
    const env = childEnv(ctx.env, ctx.home);
    const configured = yield* envVar(ctx, "NODE_T3_URL");
    const url = yield* Effect.promise(() => discoverT3Url(configured, binary, env));
    if (!url.ok) return yield* Effect.fail(configFailure(url.detail));
    const useCli = one(parsed, "adapter") === "cli";
    if (useCli && !binary.ok) {
      return yield* Effect.fail(
        configFailure(`The t3 binary cannot be used (${binary.reason}): ${binary.detail}`),
      );
    }
    const projectId = (yield* envVar(ctx, "NODE_T3_PROJECT_ID")) || undefined;
    const http = useCli
      ? undefined
      : makeT3HttpAdapter({ baseUrl: url.url, stateDir: state, binary, childEnv: env, projectId });
    const adapter = http ?? makeT3CliAdapter({ binary, childEnv: env });
    return {
      base,
      key,
      host,
      minRole: role.rank,
      state,
      t3Url: url.url,
      binaryNote: binary.ok ? "found" : `${binary.reason}: ${binary.detail}`,
      adapter,
      http,
    };
  });

const startNode = (ctx: Ctx, parsed: Parsed, json: boolean): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    const s = yield* setup(ctx, parsed);
    const client = makePressbedClient(s.base, s.key);
    const stop = new AbortController();
    const onStop = (): void => stop.abort();
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
    ctx.err(`node: ${s.host} up, comment turns from role ${s.minRole}\n`);
    const exit = yield* Effect.promise(() =>
      runNode({
        client,
        adapter: s.adapter,
        stateDir: s.state,
        host: s.host,
        minRole: s.minRole,
        signal: stop.signal,
        log: (line) => ctx.err(`node: ${line}\n`),
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.off("SIGINT", onStop);
          process.off("SIGTERM", onStop);
        }),
      ),
    );
    if (json) emitJson(ctx, { ok: exit.reason === "stopped", reason: exit.reason });
    if (exit.reason === "refused") {
      return yield* Effect.fail(failure("authorization", exit.message, { exit: EXIT_FAILED }));
    }
    return EXIT_OK;
  });

const pairNode = (ctx: Ctx, parsed: Parsed, json: boolean): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    const s = yield* setup(ctx, parsed);
    if (s.http === undefined) {
      return yield* Effect.fail(configFailure("Pairing needs the http adapter."));
    }
    const http = s.http;
    const token = yield* http
      .pair()
      .pipe(
        Effect.mapError((problem) => failure("network", `T3 pairing failed: ${problem.message}`)),
      );
    if (json) emitJson(ctx, { ok: true, t3Url: s.t3Url, expiresAt: token.expiresAt });
    else ctx.out(`Paired with ${s.t3Url}. The token is valid until ${token.expiresAt}.\n`);
    return EXIT_OK;
  });

const statusNode = (ctx: Ctx, parsed: Parsed, json: boolean): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    const s = yield* setup(ctx, parsed);
    const paired = s.http?.tokenInfo();
    const summary = {
      ok: true,
      base: s.base,
      host: s.host,
      triggerMinRole: s.minRole,
      adapter: s.http === undefined ? "cli" : "http",
      t3Url: s.t3Url,
      t3Binary: s.binaryNote,
      t3TokenExpiresAt: paired?.expiresAt ?? null,
    };
    if (json) emitJson(ctx, summary);
    else {
      ctx.out(
        [
          `server:   ${summary.base}`,
          `host:     ${summary.host}`,
          `comments: role rank ${summary.triggerMinRole} and up`,
          `adapter:  ${summary.adapter} (${summary.t3Url})`,
          `t3 binary: ${summary.t3Binary}`,
          `t3 token: ${summary.t3TokenExpiresAt ?? "not paired"}`,
          "",
        ].join("\n"),
      );
    }
    return EXIT_OK;
  });

export const nodeMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === "--help" || verb === "-h") {
    ctx.out(NODE_USAGE);
    return Effect.succeed(verb === undefined ? 2 : EXIT_OK);
  }
  const body =
    verb === "start"
      ? startNode
      : verb === "pair"
        ? pairNode
        : verb === "status"
          ? statusNode
          : undefined;
  if (body === undefined) {
    return Effect.succeed(usageError(ctx, "pressbed node", `unknown command '${verb}'`));
  }
  const parsed = parseArgv(rest, NODE_SPEC);
  if (!isParsed(parsed)) return Effect.succeed(usageError(ctx, `pressbed node ${verb}`, parsed));
  if (flag(parsed, "help")) {
    ctx.out(NODE_USAGE);
    return Effect.succeed(EXIT_OK);
  }
  const json = flag(parsed, "json");
  return body(ctx, parsed, json).pipe(
    Effect.catch((problem) => Effect.succeed(report(ctx, `pressbed node ${verb}`, json, problem))),
  );
};
