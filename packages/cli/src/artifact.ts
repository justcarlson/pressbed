/**
 * `pressbed artifact ...`: the artifact capability contracts projected onto the command line.
 * Each contract becomes one command (`pressbed artifact doc-put REF PATH --data JSON`) whose
 * handler calls the server's `/api/a/...` route for that contract, so the CLI, the HTTP routes
 * and `/mcp` all read the one contract.
 */
/* oxlint-disable executor/no-effect-escape-hatch -- one cast joins a generic contract to its HTTP call */
import { NodeServices } from "@effect/platform-node";
import { Cause, Effect, Schema } from "effect";
import { Command } from "effect/cli";
import * as Stdio from "effect/Stdio";
import {
  ArtifactConflict,
  ArtifactFault,
  ArtifactForbidden,
  ArtifactLimit,
  ArtifactNotFound,
} from "@pressbed/artifact-docs";
import * as contracts from "@pressbed/artifact-docs/contracts";
import * as chatContracts from "@pressbed/agent-chat/contracts";
import * as commentContracts from "@pressbed/comments/contracts";
import { Authorize, implement, InvalidInput, toCommand } from "@pressbed/capability";
import type {
  AnyContract,
  Capability,
  ContractFailureOf,
  InputOf,
  OutputOf,
} from "@pressbed/capability";
import { exportSiteGithubCapability } from "@pressbed/export-static/site-github";
import { exportMain, siteGithubHost } from "./artifact-export.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, isRec, jsonOf, rstripSlash, strOf } from "./base.ts";
import type { Ctx, Rec } from "./base.ts";
import { bodyText, sendJson } from "./http.ts";
import type { HttpResult } from "./http.ts";

const PROG = "pressbed artifact";

/** The server and key of this run. */
interface Target {
  readonly baseUrl: string;
  readonly key: string;
}

type Failed =
  | ArtifactConflict
  | ArtifactFault
  | ArtifactForbidden
  | ArtifactLimit
  | ArtifactNotFound
  | InvalidInput;

const intOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;

/** A server refusal as the contract's own failure. */
const failedWith = (status: number, body: Rec): Failed => {
  const message =
    strOf(body["message"]) ?? strOf(body["error"]) ?? `The server answered ${status}.`;
  if (status === 400) return new InvalidInput({ message });
  if (status === 401 || status === 403) return new ArtifactForbidden({ message });
  if (status === 404) return new ArtifactNotFound({ message });
  if (status === 409) {
    const head = intOf(body["head"]);
    const base = intOf(body["base"]);
    const rev = intOf(body["rev"]);
    return new ArtifactConflict({
      message,
      ...(head === undefined ? {} : { head }),
      ...(base === undefined ? {} : { base }),
      ...(rev === undefined ? {} : { rev }),
    });
  }
  if (status === 422) return new ArtifactLimit({ message });
  return new ArtifactFault({ message });
};

const queryOf = (fields: Rec): string => {
  const pairs = Object.entries(fields).flatMap(([name, value]) =>
    value === undefined || value === null ? [] : [`${name}=${encodeURIComponent(String(value))}`],
  );
  return pairs.length === 0 ? "" : `?${pairs.join("&")}`;
};

/** The URL, method and body of one contract call. `:name` segments take their field. */
const requestOf = (contract: AnyContract, input: Rec) => {
  const route = contract.http;
  const used = new Set<string>();
  const path = (route?.path ?? "").replaceAll(/:([A-Za-z]+)/g, (_match, name: string) => {
    used.add(name);
    return name === "path"
      ? String(input[name] ?? "")
          .split("/")
          .map(encodeURIComponent)
          .join("/")
      : encodeURIComponent(String(input[name] ?? ""));
  });
  const rest = Object.fromEntries(Object.entries(input).filter(([name]) => !used.has(name)));
  const method = route?.method ?? "POST";
  if (method === "GET" || method === "DELETE") {
    const { ifMatch, ...query } = rest;
    return {
      method,
      path: `/api${path}${queryOf(query)}`,
      headers: ifMatch === undefined ? {} : { "If-Match": String(ifMatch) },
      payload: undefined,
    };
  }
  const { ifMatch, data, ...fields } = rest;
  const isDoc = path.includes("/d/");
  return {
    method,
    path: `/api${path}`,
    headers: ifMatch === undefined ? {} : { "If-Match": String(ifMatch) },
    // A document is the body itself; every other call sends its fields.
    payload: isDoc ? data : { ...fields, ...(data === undefined ? {} : { data }) },
  };
};

const decodeOutput = (contract: AnyContract, status: number, result: HttpResult) => {
  const body = jsonOf(bodyText(result));
  if (status >= 200 && status < 300) {
    return Schema.decodeUnknownEffect(contract.output)(body).pipe(
      Effect.mapError(
        () => new ArtifactFault({ message: "The server's answer has an odd shape." }),
      ),
    );
  }
  return Effect.fail(failedWith(status, isRec(body) ? body : {}));
};

/** The handler of one contract: call its HTTP route. */
const overHttp =
  <C extends AnyContract>(target: Target, contract: C) =>
  (input: InputOf<C>["Type"]) =>
    Effect.gen(function* () {
      const call = requestOf(contract, isRec(input) ? input : {});
      const result = yield* sendJson(`${rstripSlash(target.baseUrl)}${call.path}`, {
        method: call.method,
        token: target.key,
        headers: { Accept: "application/json", ...call.headers },
        ...(call.payload === undefined ? {} : { payload: call.payload }),
      }).pipe(Effect.mapError((net) => new ArtifactFault({ message: net.message })));
      return yield* decodeOutput(contract, result.status, result);
    }) as Effect.Effect<OutputOf<C>["Type"], ContractFailureOf<C>["Type"]>;

const implemented = <C extends AnyContract>(target: Target, contract: C): Capability<C> =>
  implement(contract, overHttp(target, contract));

const withPath = { positional: ["ref", "path"] } as const;
const withRef = { positional: ["ref"] } as const;
const withId = { positional: ["ref", "id"] } as const;
const withSid = { positional: ["ref", "sid"] } as const;

/** One command per contract. */
const commandsFor = (target: Target) => [
  toCommand(implemented(target, contracts.artifactCreate), { name: "create" }),
  toCommand(implemented(target, contracts.artifactList), { name: "list" }),
  toCommand(implemented(target, contracts.artifactGet), { name: "get", ...withRef }),
  toCommand(implemented(target, contracts.artifactUpdate), { name: "update", ...withRef }),
  toCommand(implemented(target, contracts.artifactDelete), { name: "delete", ...withRef }),
  toCommand(implemented(target, contracts.artifactVersions), { name: "versions", ...withRef }),
  toCommand(implemented(target, contracts.artifactCommit), { name: "commit", ...withRef }),
  toCommand(implemented(target, contracts.artifactReadFile), { name: "read-file", ...withPath }),
  toCommand(implemented(target, contracts.artifactDocGet), { name: "doc-get", ...withPath }),
  toCommand(implemented(target, contracts.artifactDocList), { name: "doc-list", ...withRef }),
  toCommand(implemented(target, contracts.artifactDocPut), { name: "doc-put", ...withPath }),
  toCommand(implemented(target, contracts.artifactDocPatch), { name: "doc-patch", ...withPath }),
  toCommand(implemented(target, contracts.artifactDocDelete), { name: "doc-delete", ...withPath }),
  toCommand(implemented(target, contracts.artifactCheckpoint), { name: "checkpoint", ...withRef }),
  // CLI only: it needs `git`, `gh` and the person's own GitHub login, so no HTTP or MCP route has it.
  toCommand(exportSiteGithubCapability, { name: "site-github", ...withRef }),
];

/** `pressbed artifact comment ...`: signed comment threads. */
const commentCommands = (target: Target) =>
  Command.make("comment").pipe(
    Command.withDescription("Read and write the signed comment threads of an artifact."),
    Command.withSubcommands([
      toCommand(implemented(target, commentContracts.commentList), { name: "list", ...withRef }),
      toCommand(implemented(target, commentContracts.commentCreate), {
        name: "create",
        ...withRef,
      }),
      toCommand(implemented(target, commentContracts.commentReply), { name: "reply", ...withId }),
      toCommand(implemented(target, commentContracts.commentResolve), {
        name: "resolve",
        ...withId,
      }),
      toCommand(implemented(target, commentContracts.commentSendAgent), {
        name: "send-agent",
        ...withId,
      }),
      toCommand(implemented(target, commentContracts.commentDelete), {
        name: "delete",
        ...withId,
      }),
    ]),
  );

/** `pressbed artifact chat ...`: the owner's agent chats. */
const chatCommands = (target: Target) =>
  Command.make("chat").pipe(
    Command.withDescription("Talk to the artifact's agent. Chats belong to the owner alone."),
    Command.withSubcommands([
      toCommand(implemented(target, chatContracts.chatList), { name: "list", ...withRef }),
      toCommand(implemented(target, chatContracts.chatGet), { name: "get", ...withSid }),
      toCommand(implemented(target, chatContracts.chatCreate), { name: "create", ...withRef }),
      toCommand(implemented(target, chatContracts.chatReply), { name: "reply", ...withSid }),
      toCommand(implemented(target, chatContracts.chatRetry), { name: "retry", ...withSid }),
    ]),
  );

const rootFor = (target: Target) =>
  Command.make("artifact").pipe(
    Command.withDescription(
      "Create and change artifacts, their files, documents, comments and agent chats.",
    ),
    Command.withSubcommands([
      ...commandsFor(target),
      commentCommands(target),
      chatCommands(target),
    ]),
  );

/** `--base-url VALUE` is read by the dispatcher; the command line library never sees it. */
const withoutBaseUrl = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const kept: Array<string> = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index] ?? "";
    if (item === "--base-url") {
      index += 1;
    } else if (!item.startsWith("--base-url=")) {
      kept.push(item);
    }
  }
  return kept;
};

/**
 * Run `pressbed artifact ARGV`. `env` has the server and key that the dispatcher resolved. A
 * server refusal prints as a message on stderr, or as `{"ok":false,...}` with `--json`, and exits 1.
 */
export const artifactMain = (
  ctx: Ctx,
  env: Readonly<Record<string, string | undefined>>,
  argv: ReadonlyArray<string>,
): Effect.Effect<number> => {
  const baseUrl = env["PRESSBED_BASE_URL"] ?? env["TAILPLAN_BASE_URL"] ?? "";
  const key = env["PRESSBED_API_KEY"] ?? env["TAILPLAN_API_KEY"] ?? "";
  if (baseUrl === "" || key === "") {
    ctx.err(`${PROG}: set PRESSBED_BASE_URL and PRESSBED_API_KEY, or run pressbed connect.\n`);
    return Effect.succeed(EXIT_USAGE);
  }
  const args = withoutBaseUrl(argv);
  // `export` saves a file, so it is a plain command, not a contract call.
  if (args[0] === "export") return exportMain(ctx, { baseUrl, key }, args.slice(1));
  const wantsJson = args.includes("--json");
  const run = Effect.gen(function* () {
    const real = yield* Stdio.Stdio;
    yield* rootFor({ baseUrl, key }).pipe(
      Command.run({ version: "0.0.0" }),
      Effect.provideService(Stdio.Stdio, { ...real, args: Effect.succeed(args) }),
      Effect.provide(Authorize.allowAll),
      Effect.provide(siteGithubHost({ baseUrl, key })),
    );
    return EXIT_OK;
  });
  return run.pipe(
    Effect.provide(NodeServices.layer),
    Effect.catchCause((cause) => {
      if (!wantsJson) {
        ctx.err(`${PROG}: ${Cause.pretty(cause).split("\n")[0] ?? "failed"}\n`);
      }
      return Effect.succeed(EXIT_FAILED);
    }),
  );
};
