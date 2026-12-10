/** The Connect page commands: package specs and the copy text for terminals and agents. */
import { resolveEnv } from "@pressbed/core/brand";
import { Effect, Predicate } from "effect";

/** The package specs that the connect commands install. */
export interface ConnectSpecs {
  readonly npx: string;
}

export const CONNECT_SPEC_DEFAULTS: ConnectSpecs = { npx: "github:justcarlson/pressbed" };

// A package spec goes into a shell command that people copy. Allow no spaces, quotes, or a leading dash.
const SPEC_RE = /^[A-Za-z0-9@][A-Za-z0-9@:/._+#=~-]{0,199}$/u;

const connectSpecEnv = (
  name: string,
  environ: Readonly<Record<string, string | undefined>>,
): string =>
  Effect.runSync(
    resolveEnv(`CONNECT_${name.toUpperCase()}_SPEC`, { environ }).pipe(
      Effect.map((value) => value.trim()),
      Effect.catchTag("EnvConflictError", (error) =>
        Effect.sync(() => {
          process.stderr.write(
            `Warning: ${error.newKey} and ${error.legacyKey} are both set to different values; ` +
              `unset ${error.legacyKey} or make them match; falling back to default ${name} connect spec.\n`,
          );
          // A conflict names no safe spec, so the built-in default applies.
          return "";
        }),
      ),
    ),
  );

/**
 * The npx package spec from PRESSBED_CONNECT_NPX_SPEC. The legacy TAILPLAN_CONNECT_NPX_SPEC name
 * still works.
 */
export const connectSpecs = (
  environ: Readonly<Record<string, string | undefined>> = process.env,
): ConnectSpecs => {
  const value = connectSpecEnv("npx", environ);
  return { npx: SPEC_RE.test(value) ? value : CONNECT_SPEC_DEFAULTS.npx };
};

const SHLEX_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/u;

/** Python `shlex.quote`. */
const shlexQuote = (text: string): string =>
  text === "" ? "''" : SHLEX_SAFE.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`;

/** The copy text for the connect page: commands and agent prompts. */
export const connectCommands = (
  baseUrl: string,
  code: string | null | undefined,
  specs: ConnectSpecs,
  workspaces: ReadonlyArray<string> | null | undefined = undefined,
): Readonly<Record<string, string>> => {
  const raw = baseUrl.replace(/\/+$/u, "");
  const base = shlexQuote(raw);
  const npx = specs.npx;
  const npxBrowser = `npx -y ${npx} connect ${base}`;
  const compose = "docker compose -f ./pressbed/compose.yaml up -d";
  const check =
    workspaces !== null && workspaces !== undefined && workspaces.length > 0
      ? `2. Check that the output lists these workspaces: ${workspaces.join(", ")}.\n`
      : "2. Check that the output names your account and workspaces.\n";
  const follow = "3. Then follow the skill that the command installs to publish drafts.";
  const commands: Record<string, string> = {
    npxBrowser,
    agentBrowser:
      `Connect this machine to the Pressbed at ${raw}.\n` +
      `1. Run: ${npxBrowser}\n   It prints a code and a link. Ask me to approve the code in ` +
      `my browser.\n${check}${follow}`,
    selfHostNpx: `npx -y ${npx} init ./pressbed\n${compose}`,
    selfHostAgent:
      "Deploy a self-hosted Pressbed on this machine. It must have Docker. It works with " +
      `Tailscale Serve.\n1. Run: npx -y ${npx} init ./pressbed\n2. Run: ${compose}\n` +
      "3. Follow the next steps that init prints, then tell me the Pressbed URL.",
  };
  if (Predicate.isString(code) && code !== "") {
    const quoted = shlexQuote(code);
    const npxCode = `${npxBrowser} --code ${quoted}`;
    commands["npxCode"] = npxCode;
    commands["agentCode"] =
      `Connect this machine to the Pressbed at ${raw}.\n` +
      `1. Run: ${npxCode}\n   The code works once and expires in 10 ` +
      `minutes.\n${check}${follow}`;
  }
  return commands;
};
