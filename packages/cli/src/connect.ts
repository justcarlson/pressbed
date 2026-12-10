/* oxlint-disable executor/no-try-catch-or-throw -- node fs boundary: a failed skill write is one result row */
/**
 * `connect` and `skill install`. Connect trades a one-time code or a browser approval for an API
 * key, saves it and installs the agent skill.
 */
import { Effect, Option } from "effect";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flag, isParsed, one, parseArgv } from "./args.ts";
import type { ArgSpec } from "./args.ts";
import {
  atomicWrite,
  attempt,
  failure,
  isLoopbackHost,
  isRec,
  isStr,
  parseHttpUrl,
  parseJson,
  strOf,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { send } from "./http.ts";
import { deviceLogin, defaultClientName, keyIsSafe } from "./manage.ts";
import { credentialsPath, saveCredentials } from "./state.ts";
import { expandUser } from "./upload.ts";

const UNREACHABLE_HINT =
  "Accept the Tailscale share invite and run this on a machine connected to Tailscale.";
const SSH_SKILL_MARKERS = ["tailplan-share-remote", "install-client.sh"];
const SKILL_AGENT_DIRS = [".claude", ".codex", ".cursor"];

export const fail = (message: string): Failure => failure("connect", message);

export const emitJson = (ctx: Ctx, payload: unknown): void =>
  ctx.out(`${JSON.stringify(payload)}\n`);

/** A connect step failed. The message is safe to print. */
export const report = (ctx: Ctx, prog: string, json: boolean, problem: Failure): number => {
  if (json) emitJson(ctx, { ok: false, error: problem.message });
  else ctx.err(`${prog}: ${problem.message}\n`);
  return problem.exit;
};

export const usageError = (ctx: Ctx, prog: string, message: string): number => {
  ctx.err(`${prog}: ${message}\n`);
  return 2;
};

// --- Requests ------------------------------------------------------------------------------------

interface Answer {
  readonly status: number;
  readonly data: Rec;
}

const httpJson = (
  base: string,
  path: string,
  options: { method?: string; payload?: Rec; token?: string; timeoutMs?: number } = {},
) =>
  send({
    url: base + path,
    method: options.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(options.token === undefined || options.token === ""
        ? {}
        : { Authorization: `Bearer ${options.token}` }),
    },
    ...(options.payload === undefined ? {} : { body: JSON.stringify(options.payload) }),
    timeoutMs: options.timeoutMs ?? 20_000,
    maxBytes: 1 << 20,
  }).pipe(
    Effect.map((reply): Answer => {
      const data = Option.getOrUndefined(parseJson(reply.body.toString("utf8")));
      return { status: reply.status, data: isRec(data) ? data : {} };
    }),
  );

const connectBaseUrl = (
  value: string,
  allowInsecureHttp: boolean,
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const parsed = parseHttpUrl(value, "URL", true);
    if (isStr(parsed)) return yield* fail(parsed);
    if (parsed.scheme === "http") {
      if (!isLoopbackHost(parsed.host))
        return yield* fail("The URL must use HTTPS. Plain HTTP works only for a loopback address.");
      if (!allowInsecureHttp)
        return yield* fail(
          "Plain HTTP needs --allow-insecure-http, and only for a loopback address.",
        );
    }
    return parsed.url;
  });

const preflight = (base: string): Effect.Effect<void, Failure> =>
  httpJson(base, "/healthz", { timeoutMs: 10_000 }).pipe(
    Effect.catchTag("NetError", () =>
      Effect.fail(fail(`Cannot reach ${base}. ${UNREACHABLE_HINT}`)),
    ),
    Effect.flatMap(({ status, data }) =>
      status === 200 && data["ok"] === true
        ? Effect.void
        : Effect.fail(fail(`${base} answered, but it is not a Pressbed server.`)),
    ),
  );

const redirected = (base: string): Failure =>
  fail(`${base} redirected the request. Use the final HTTPS URL of the server.`);

const exchangeCode = (
  base: string,
  code: string,
  clientName: string,
): Effect.Effect<{ readonly apiKey: string; readonly keyId: string | undefined }, Failure> =>
  Effect.gen(function* () {
    const { status, data } = yield* httpJson(base, "/api/auth/cli/poll", {
      method: "POST",
      payload: { deviceCode: code, clientName },
    }).pipe(Effect.catchTag("NetError", () => Effect.fail(fail(UNREACHABLE_HINT))));
    if (status >= 300 && status < 400) return yield* redirected(base);
    const key = data["apiKey"];
    if (status === 200 && key !== undefined && key !== null && key !== "") {
      if (!keyIsSafe(key)) return yield* fail("The server sent a key in an unexpected form.");
      return { apiKey: key, keyId: strOf(data["keyId"]) };
    }
    if (status === 200 && data["status"] === "pending")
      return yield* fail(
        "The connect code is not approved yet. Approve it, then run connect again.",
      );
    if (status === 403 || data["status"] === "denied")
      return yield* fail("The connect code was denied.");
    if (status === 404 || status === 410 || data["status"] === "expired")
      return yield* fail("The connect code expired or was already used. Ask for a new one.");
    return yield* fail(`The server rejected the connect code (HTTP ${status}).`);
  });

/** The workspaces the account can publish to, and whether it can publish. */
export const publishWorkspaces = (me: Rec): { names: string[]; canPublish: boolean } => {
  const names: string[] = [];
  const listed = me["publishWorkspaces"];
  if (Array.isArray(listed)) {
    for (const item of listed) {
      const name = isRec(item) ? item["name"] : item;
      if (isStr(name) && name !== "") names.push(name);
    }
  } else {
    const workspaces = me["workspaces"];
    const pairs: Array<readonly [unknown, unknown]> = isRec(workspaces)
      ? Object.entries(workspaces)
      : Array.isArray(workspaces)
        ? workspaces
            .filter(isRec)
            .map((item): readonly [unknown, unknown] => [item["name"], item["role"]])
        : [];
    for (const [name, rawRole] of pairs) {
      const role = isRec(rawRole) ? rawRole["role"] : rawRole;
      if (isStr(name) && (role === "editor" || role === "admin")) names.push(name);
    }
  }
  const declared = me["canPublish"];
  return {
    names,
    canPublish:
      typeof declared === "boolean" ? declared : names.length > 0 || me["instanceRole"] === "admin",
  };
};

// --- Skill files ---------------------------------------------------------------------------------

/** The skill text. The source tree and the npm package both keep it two or three folders up. */
export const bundledSkillText = (): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const dir = import.meta.dirname;
    for (const candidate of [
      join(dir, "..", "..", "skills", "pressbed", "SKILL.md"),
      join(dir, "..", "..", "..", "skills", "pressbed", "SKILL.md"),
    ]) {
      if (existsSync(candidate)) {
        const text = yield* attempt(
          () => readFileSync(candidate, "utf8"),
          () => fail("The bundled SKILL.md is missing. Reinstall Pressbed."),
        );
        return text;
      }
    }
    return yield* fail("The bundled SKILL.md is missing. Reinstall Pressbed.");
  });

export const skillTargets = (home: string): string[] => [
  join(home, ".agents", "skills", "pressbed", "SKILL.md"),
  ...SKILL_AGENT_DIRS.filter((name) => {
    try {
      return lstatSync(join(home, name)).isDirectory();
    } catch {
      return false;
    }
  }).map((name) => join(home, name, "skills", "pressbed", "SKILL.md")),
];

interface SkillResult {
  readonly path: string;
  readonly status: string;
  readonly note?: string;
}

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

const installSkillFiles = (
  targets: ReadonlyArray<string>,
  text: string,
  replaceSsh: boolean,
): SkillResult[] =>
  targets.map((target): SkillResult => {
    try {
      if (isLink(target) || isLink(join(target, ".."))) {
        return { path: target, status: "skipped", note: "The target is a symlink. Left as it is." };
      }
      const existing = existsSync(target) ? readFileSync(target, "utf8") : undefined;
      if (existing === text) return { path: target, status: "unchanged" };
      if (
        existing !== undefined &&
        !replaceSsh &&
        SSH_SKILL_MARKERS.some((m) => existing.includes(m))
      )
        return {
          path: target,
          status: "skipped",
          note: "This is an SSH-based skill. Pass --replace-ssh to replace it.",
        };
      atomicWrite(target, text, 0o644);
      return { path: target, status: existing === undefined ? "installed" : "updated" };
    } catch {
      return { path: target, status: "failed", note: "OSError: could not write the skill." };
    }
  });

const printSkills = (ctx: Ctx, results: ReadonlyArray<SkillResult>): void => {
  for (const item of results)
    ctx.out(`Skill ${item.status}: ${item.path}${item.note ? ` (${item.note})` : ""}\n`);
};

const needsReplaceSsh = (results: ReadonlyArray<SkillResult>): boolean =>
  results.some((item) => item.status === "skipped" && (item.note ?? "").includes("--replace-ssh"));

// --- Commands ------------------------------------------------------------------------------------

const CONNECT_SPEC: ArgSpec = {
  opts: [
    { names: ["--code"], kind: "one" },
    { names: ["--no-skill"], kind: "flag" },
    { names: ["--replace-ssh"], kind: "flag" },
    { names: ["--client-name"], kind: "one" },
    { names: ["--allow-insecure-http"], kind: "flag" },
    { names: ["--json"], kind: "flag" },
  ],
  positionals: [{ name: "url" }],
};

const CONNECT_HELP =
  "usage: pressbed connect [-h] [--code CODE] [--no-skill] [--replace-ssh] [--client-name NAME] [--allow-insecure-http] [--json] url\n";

export const connectMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const prog = "pressbed connect";
  const parsed = parseArgv(argv, CONNECT_SPEC);
  if (!isParsed(parsed)) return Effect.succeed(usageError(ctx, prog, parsed));
  if (flag(parsed, "help")) {
    ctx.out(CONNECT_HELP);
    return Effect.succeed(0);
  }
  const json = flag(parsed, "json");
  return Effect.gen(function* () {
    const base = yield* connectBaseUrl(parsed.pos[0] ?? "", flag(parsed, "allow-insecure-http"));
    yield* preflight(base);
    const clientName = one(parsed, "client-name") || defaultClientName();
    const code = one(parsed, "code");
    let key: string;
    let keyId: string | undefined;
    if (code !== undefined && code !== "") {
      const exchanged = yield* exchangeCode(base, code.trim(), clientName);
      key = exchanged.apiKey;
      keyId = exchanged.keyId;
    } else {
      key = yield* deviceLogin(
        ctx,
        (path, method, payload) =>
          httpJson(base, path, { method, payload }).pipe(
            Effect.catchTag("NetError", () => Effect.fail(fail(UNREACHABLE_HINT))),
            Effect.flatMap(({ status, data }) => {
              if (status >= 300 && status < 400) return Effect.fail(redirected(base));
              if (status >= 400) {
                const text = strOf(data["error"]) || `HTTP ${status}`;
                return Effect.fail(
                  failure(
                    "configuration",
                    status === 410 && !text.toLowerCase().includes("expired")
                      ? "The sign-in code expired."
                      : text,
                  ),
                );
              }
              return Effect.succeed(data);
            }),
          ),
        clientName,
        () => fail("The server sent a key in an unexpected form."),
      );
    }
    yield* saveCredentials(ctx, base, key, { keyId });
    const { status, data: me } = yield* httpJson(base, "/api/me", { token: key }).pipe(
      Effect.catchTag("NetError", () =>
        Effect.fail(fail(`Saved the key, but could not verify it. ${UNREACHABLE_HINT}`)),
      ),
    );
    if (status !== 200 || me["ok"] === false || !me["accountName"])
      return yield* fail(
        `Saved the key, but ${base} did not accept it (HTTP ${status}). Ask for a new code.`,
      );
    const account = String(me["accountName"]);
    const defaultWorkspace = strOf(me["defaultWorkspace"]);
    yield* saveCredentials(ctx, base, key, {
      keyId: keyId ?? strOf(me["apiKeyId"]),
      accountName: account,
      defaultWorkspace,
    });
    const { names, canPublish } = publishWorkspaces(me);
    const warnings = canPublish
      ? []
      : ["This account cannot publish yet. Ask the owner for an editor role in a workspace."];
    let skills: SkillResult[] = [];
    if (!flag(parsed, "no-skill")) {
      const text = yield* bundledSkillText();
      skills = installSkillFiles(skillTargets(ctx.home), text, flag(parsed, "replace-ssh"));
    }
    if (json) {
      emitJson(ctx, {
        ok: true,
        baseUrl: base,
        accountName: account,
        defaultWorkspace: defaultWorkspace ?? null,
        publishWorkspaces: names,
        canPublish,
        warnings,
        credentials: credentialsPath(ctx),
        skills,
      });
      return 0;
    }
    ctx.out(`Connected to ${base} as ${account}.\n`);
    ctx.out(`Default workspace: ${defaultWorkspace || "none"}\n`);
    ctx.out(`Publish workspaces: ${names.length > 0 ? names.join(", ") : "none"}\n`);
    for (const warning of warnings) ctx.err(`Warning: ${warning}\n`);
    printSkills(ctx, skills);
    if (needsReplaceSsh(skills))
      ctx.out("Run connect again with --replace-ssh to replace an SSH-based skill.\n");
    ctx.out("Next: pressbed upload FILE --new\n");
    return 0;
  }).pipe(Effect.catch((problem) => Effect.succeed(report(ctx, prog, json, problem))));
};

const SKILL_SPEC: ArgSpec = {
  opts: [
    { names: ["--replace-ssh"], kind: "flag" },
    { names: ["--dir"], kind: "one" },
    { names: ["--json"], kind: "flag" },
  ],
};

export const skillMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const prog = "pressbed skill";
  if (argv[0] !== "install")
    return Effect.succeed(
      usageError(ctx, prog, "use: pressbed skill install [--replace-ssh] [--dir PATH] [--json]"),
    );
  const parsed = parseArgv(argv.slice(1), SKILL_SPEC);
  if (!isParsed(parsed)) return Effect.succeed(usageError(ctx, prog, parsed));
  if (flag(parsed, "help")) {
    ctx.out("usage: pressbed skill install [-h] [--replace-ssh] [--dir DIR] [--json]\n");
    return Effect.succeed(0);
  }
  const json = flag(parsed, "json");
  return Effect.gen(function* () {
    const dir = one(parsed, "dir");
    const targets =
      dir !== undefined && dir !== ""
        ? [join(expandUser(ctx, dir), "pressbed", "SKILL.md")]
        : skillTargets(ctx.home);
    const results = installSkillFiles(
      targets,
      yield* bundledSkillText(),
      flag(parsed, "replace-ssh"),
    );
    const failed = results.some((item) => item.status === "failed");
    if (json) emitJson(ctx, { ok: !failed, skills: results });
    else {
      printSkills(ctx, results);
      if (needsReplaceSsh(results))
        ctx.out("Run again with --replace-ssh to replace an SSH-based skill.\n");
    }
    return failed ? 1 : 0;
  }).pipe(Effect.catch((problem) => Effect.succeed(report(ctx, prog, json, problem))));
};
