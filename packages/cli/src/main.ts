/**
 * The `pressbed` command line: one dispatcher over upload, management, connect, init, skill, ui and
 * the public-share commands. The order matches the first word of the arguments.
 */
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import * as Stdio from "effect/Stdio";
import { main as publicShareMain } from "@pressbed/public-share/cli";
import { execute as uiExecute } from "@pressbed/ui/cli";
import { artifactMain } from "./artifact.ts";
import { CLI_VERSION, EXIT_OK, emitFailure, originOf } from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { connectMain, skillMain } from "./connect.ts";
import { FILE_COMMANDS, filesMain } from "./files.ts";
import { initMain } from "./init.ts";
import { MANAGEMENT_COMMANDS, managementMain } from "./manage.ts";
import { publicInitMain } from "./public-init.ts";
import { siteMain } from "./site.ts";
import { nodeMain } from "./node.ts";
import { reindexMain, workerMain } from "./worker.ts";
import { defaultBaseUrl, lookupApiKey, turnLock } from "./state.ts";
import { uiPublishMain } from "./ui-publish.ts";
import { UPLOAD_USAGE, uploadMain } from "./upload.ts";

const PUBLIC_SHARE_COMMANDS: ReadonlySet<string> = new Set(
  "publish-public revoke-public sweep-expired open export-capsule list-public keygen deploy-sandbox".split(
    " ",
  ),
);
/** These two read a private draft, so they get the stored key for their server. */
const PUBLIC_SHARE_DRAFT_COMMANDS: ReadonlySet<string> = new Set([
  "publish-public",
  "export-capsule",
]);

/** The last value of `--name VALUE` or `--name=VALUE`. Nothing after a bare `--` is an option. */
export const optionValue = (argv: ReadonlyArray<string>, name: string): string | undefined => {
  let found: string | undefined;
  let index = 0;
  while (index < argv.length) {
    const item = argv[index] ?? "";
    if (item === "--") break;
    const next = argv[index + 1];
    if (item === name && next !== undefined) {
      found = next;
      index += 2;
      continue;
    }
    if (item.startsWith(`${name}=`)) found = item.slice(name.length + 1);
    index += 1;
  }
  return found;
};

type Env = Record<string, string | undefined>;

/** Add the server and the key for a draft command to the environment, never to the arguments. */
const draftEnv = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<Env, Failure> =>
  Effect.gen(function* () {
    const env: Env = { ...ctx.env };
    // An agent turn runs on its turn token alone. An ambient key never reaches a turn, and a turn
    // token that cannot be used stops the command: there is no fallback.
    const turnToken = yield* turnLock(ctx);
    const flagUrl = optionValue(argv, "--base-url");
    const nonEmpty = (value: string | undefined): string | undefined =>
      value === undefined || value === "" ? undefined : value;
    const envUrl = nonEmpty(env["PRESSBED_BASE_URL"]) ?? nonEmpty(env["TAILPLAN_BASE_URL"]);
    let baseUrl = nonEmpty(flagUrl) ?? envUrl;
    if (baseUrl === undefined) {
      baseUrl = yield* defaultBaseUrl(ctx).pipe(Effect.catch(() => Effect.succeed(undefined)));
    }
    const otherServer =
      nonEmpty(flagUrl) !== undefined &&
      envUrl !== undefined &&
      (originOf(flagUrl ?? "") || flagUrl) !== (originOf(envUrl) || envUrl);
    if (otherServer) {
      // The key in the environment belongs to the environment's server. Another server never gets it.
      delete env["PRESSBED_API_KEY"];
      delete env["TAILPLAN_API_KEY"];
      env["PRESSBED_BASE_URL"] = flagUrl ?? "";
      delete env["TAILPLAN_BASE_URL"];
    } else if (baseUrl !== undefined && envUrl === undefined) {
      env["PRESSBED_BASE_URL"] = baseUrl;
    }
    if (turnToken !== undefined) {
      env["PRESSBED_API_KEY"] = turnToken;
      delete env["TAILPLAN_API_KEY"];
    } else if (
      nonEmpty(env["PRESSBED_API_KEY"]) === undefined &&
      nonEmpty(env["TAILPLAN_API_KEY"]) === undefined
    ) {
      const key = yield* lookupApiKey(ctx, baseUrl, { ignoreEnvKey: otherServer }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      // A local file needs no key. The program names a missing key for a draft.
      if (key !== undefined) env["PRESSBED_API_KEY"] = key;
    }
    return env;
  });

const publicShare = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> =>
  Effect.gen(function* () {
    const first = argv[0] ?? "";
    const env = PUBLIC_SHARE_DRAFT_COMMANDS.has(first) ? yield* draftEnv(ctx, argv) : ctx.env;
    return yield* Effect.promise(() =>
      publicShareMain(argv, env, { out: ctx.out, err: ctx.err, readStdin: ctx.stdin }),
    );
  }).pipe(
    // A turn token that cannot be used stops the command with its own message.
    Effect.catch((problem) => Effect.succeed(emitFailure(ctx, argv.includes("--json"), problem))),
  );

/** Run the `ui` command in this process. It reads its arguments from the Stdio service. */
const ui = (args: ReadonlyArray<string>): Effect.Effect<number> =>
  Effect.gen(function* () {
    const real = yield* Stdio.Stdio;
    return yield* uiExecute.pipe(
      Effect.provideService(Stdio.Stdio, { ...real, args: Effect.succeed(args) }),
    );
  }).pipe(
    Effect.provide(NodeServices.layer),
    // The ui command reports its own failures. An unexpected one is an exit 1.
    Effect.catchCause(() => Effect.succeed(1)),
  );

const EPILOG =
  "Commands: connect, init, skill, upload, put, get, site put, worker, node, reindex, check, download, share, favorite, unfavorite, tag, archive, unarchive, list, history, whoami, auth, keys, disable, enable, delete, trash, restore, purge, publish-public, revoke-public, sweep-expired, open, export-capsule, list-public, public init, artifact, ui. Use COMMAND --help.\n";

export const run = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const first = argv[0];
  if (first !== undefined && PUBLIC_SHARE_COMMANDS.has(first)) return publicShare(ctx, argv);
  if (first === "ui" && argv[1] === "publish") return uiPublishMain(ctx, argv.slice(2));
  if (first === "ui") return ui(argv.slice(1));
  if (first === "artifact") {
    const rest = argv.slice(1);
    return draftEnv(ctx, rest).pipe(
      Effect.flatMap((env) => artifactMain(ctx, env, rest)),
      Effect.catch((problem) => Effect.succeed(emitFailure(ctx, rest.includes("--json"), problem))),
    );
  }
  if (first === "connect") return connectMain(ctx, argv.slice(1));
  if (first !== undefined && FILE_COMMANDS.has(first)) return filesMain(ctx, argv);
  // Only `site put` is a command. A bare `site` stays a folder to upload, as it was before.
  if (first === "site" && argv[1] === "put") return siteMain(ctx, argv.slice(1));
  if (first === "worker") return workerMain(ctx, argv.slice(1));
  if (first === "node") return nodeMain(ctx, argv.slice(1));
  if (first === "reindex") return reindexMain(ctx, argv.slice(1));
  if (first === "init") return initMain(ctx, argv.slice(1));
  if (first === "skill") return skillMain(ctx, argv.slice(1));
  if (first === "public" && argv[1] === "init") return publicInitMain(ctx, argv.slice(2));
  if (first !== undefined && MANAGEMENT_COMMANDS.has(first)) return managementMain(ctx, argv);
  const rest = first === "upload" ? argv.slice(1) : argv;
  const stop = rest.indexOf("--");
  const head = stop === -1 ? rest : rest.slice(0, stop);
  if (head.includes("--version")) {
    ctx.out(`pressbed ${CLI_VERSION}\n`);
    return Effect.succeed(EXIT_OK);
  }
  if (head.includes("--help") || head.includes("-h")) {
    ctx.out(`${UPLOAD_USAGE}${UPLOAD_USAGE.endsWith("\n") ? "" : "\n"}\n${EPILOG}`);
    return Effect.succeed(EXIT_OK);
  }
  return uploadMain(ctx, rest);
};
