/** Validate examples as data. Never run a command from Markdown. */
import { Option, Predicate } from "effect";
import { CommandSpec } from "effect/cli";
import { parseArgv, type ArgSpec } from "../packages/cli/src/args.ts";
import { CONNECT_SPEC, SKILL_SPEC } from "../packages/cli/src/connect.ts";
import { GET_SPEC, PUT_SPEC } from "../packages/cli/src/files.ts";
import { INIT_SPEC } from "../packages/cli/src/init.ts";
import { SPECS, rewriteTagTokens } from "../packages/cli/src/manage.ts";
import { NODE_SPEC } from "../packages/cli/src/node.ts";
import { SPEC as publicInit } from "../packages/cli/src/public-init.ts";
import { SITE_SPEC } from "../packages/cli/src/site.ts";
import { UI_PUBLISH_SPEC } from "../packages/cli/src/ui-publish.ts";
import { UPLOAD_SPEC } from "../packages/cli/src/upload.ts";
import { REINDEX_SPEC, WORKER_SPEC } from "../packages/cli/src/worker.ts";
import { ALLOWED, NO_ARGUMENT, OPTION_TABLE, isCommand } from "../packages/public-share/src/cli.ts";
import { root } from "../packages/ui/src/cli.ts";
import { resolveDesignSelection } from "../packages/ui/src/contract.ts";

const commands = new Map<string, ArgSpec>(
  Object.entries({
    ...SPECS,
    connect: CONNECT_SPEC,
    "skill install": SKILL_SPEC,
    init: INIT_SPEC,
    upload: UPLOAD_SPEC,
    "ui publish": UI_PUBLISH_SPEC,
    put: PUT_SPEC,
    get: GET_SPEC,
    "site put": SITE_SPEC,
    worker: WORKER_SPEC,
    reindex: REINDEX_SPEC,
    "node pair": NODE_SPEC,
    "node status": NODE_SPEC,
    "node start": NODE_SPEC,
    "public init": publicInit,
  }),
);

for (const { commands: children } of root.subcommands) {
  for (const { name } of children) {
    const spec = Option.getOrThrow(CommandSpec.resolve(root, [root.name, name], { builtIns: [] }));
    commands.set("ui " + name, {
      opts: spec.flags.map(({ name, aliases, type }) => ({
        names: ["--" + name, ...aliases.map((alias) => "-" + alias)],
        kind: Predicate.isTagged(type, "Boolean") ? "flag" : "one",
        ...(Predicate.isTagged(type, "Choice") ? { choices: type.values } : {}),
      })),
      positionals: spec.arguments.map(({ name, required }) => ({ name, optional: !required })),
    });
  }
}

for (const name of Object.keys(ALLOWED)) {
  if (!isCommand(name)) continue;
  commands.set(name, {
    opts: ALLOWED[name].map((key) => ({
      names: ["--" + key],
      kind: OPTION_TABLE[key].type === "boolean" ? "flag" : "one",
    })),
    positionals: NO_ARGUMENT.includes(name) ? [] : [{ name: "source", optional: name === "open" }],
  });
}

// Examples use one invocation per line, with simple single- or double-quoted arguments.
export const commandProblem = (example: string): string | undefined => {
  const words =
    example.match(/"[^"]*"|'[^']*'|[^\s'"]+/gu)?.map((word) => word.replace(/^["']|["']$/gu, "")) ??
    [];
  const pair = words.slice(0, 2).join(" ");
  const command = commands.has(pair) ? pair : (words[0] ?? "");
  const spec = commands.get(command);
  if (!spec) return "unknown Pressbed command";
  const parsed = parseArgv(rewriteTagTokens(words).slice(command.split(" ").length), spec);
  if (typeof parsed === "string") return command + ": " + parsed;
  if (command === "ui init" || command === "upload") {
    const design = resolveDesignSelection({
      explicitPack: parsed.ones.get("--pack"),
      explicitArchetype: parsed.ones.get("--archetype"),
    });
    if (design.warnings.length) return design.warnings.join(" ");
  }
  if (command === "open" && parsed.flags.has("--url-stdin") === parsed.pos.length > 0)
    return "provide a share URL or --url-stdin";
  if (command === "site put" && !parsed.flags.has("--dry-run") && !parsed.flags.has("--strict"))
    return "automated site uploads need --strict";
  if (command === "publish-public" && !parsed.flags.has("--i-approve-public-sharing"))
    return "public examples must require explicit approval";
  if (
    (command === "upload" || command === "ui publish") &&
    parsed.flags.has("--new") &&
    parsed.ones.has("--draft")
  )
    return "choose a new draft or an update";
  return undefined;
};
