/**
 * Support for the dual-CLI parity suite. Each side is one CLI (the legacy Python program or the
 * bundled Node command) with its own real Pressbed server, its own `HOME` and its own working
 * folder. A test runs the same steps on both sides, in order, so both servers hold the same state.
 * Output is scrubbed of values that differ by design (ids, ports, folders, times, secrets), then the
 * two results must match exactly: exit code, stdout and stderr.
 */
import { Context, Effect, Layer, Option, Schema } from "effect";
import type { Scope } from "effect";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../../../server/test/support/harness.ts";
import { startServer, TOKEN } from "../../../server/test/support/blackbox.ts";
import type { Running } from "../../../server/test/support/blackbox.ts";

export { TOKEN };
export const REPO = join(import.meta.dirname, "..", "..", "..", "..");
const VENV_PYTHON = join(REPO, ".venv", "bin", "python");
export const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : "python3";

export type Label = "python" | "node";

export interface Side {
  readonly label: Label;
  readonly server: Running;
  readonly home: string;
  readonly work: string;
  readonly base: string;
  /** Raw value to placeholder, learned from earlier JSON output. */
  readonly ids: Map<string, string>;
}

export class Sides extends Context.Service<Sides, { readonly python: Side; readonly node: Side }>()(
  "pressbed/cli/Sides",
) {}

const makeSide = (label: Label): Effect.Effect<Side, never, Scope.Scope> =>
  Effect.gen(function* () {
    // oxlint-disable-next-line executor/no-effect-escape-hatch -- a server that will not start fails the whole suite
    const server = yield* startServer().pipe(Effect.orDie);
    const home = yield* tempDir;
    const work = yield* tempDir;
    return { label, server, home, work, base: `http://127.0.0.1:${server.port}`, ids: new Map() };
  });

export const sidesLayer = Layer.effect(
  Sides,
  Effect.gen(function* () {
    const python = yield* makeSide("python");
    const node = yield* makeSide("node");
    return { python, node };
  }),
);

export interface Out {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Environment overrides. `null` removes a variable. */
  readonly env?:
    | Readonly<Record<string, string | null>>
    | ((side: Side) => Readonly<Record<string, string | null>>);
  /** Send no server URL and no key by default. */
  readonly bare?: boolean;
  readonly stdin?: string;
  readonly cwd?: string;
}

const program = (side: Side): readonly [string, string] =>
  side.label === "python"
    ? [PYTHON, join(REPO, "pressbed_cli.py")]
    : [process.execPath, join(REPO, "npm", "bin", "pressbed.mjs")];

/** Run one command line of one CLI as a real subprocess. */
export const exec = (
  side: Side,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Effect.Effect<Out> =>
  Effect.callback<Out>((resume) => {
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      HOME: side.home,
      USERPROFILE: side.home,
      NO_COLOR: "1",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      ...(options.bare === true ? {} : { PRESSBED_BASE_URL: side.base, PRESSBED_API_KEY: TOKEN }),
    };
    const overrides = typeof options.env === "function" ? options.env(side) : (options.env ?? {});
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) delete env[name];
      else env[name] = value;
    }
    const [command, script] = program(side);
    const child = spawn(command, [script, ...args], {
      cwd: options.cwd ?? side.work,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("close", (code) =>
      resume(
        Effect.succeed({
          code: code ?? -1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        }),
      ),
    );
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
    return Effect.sync(() => child.kill("SIGKILL"));
  });

// --- Scrubbing -----------------------------------------------------------------------------------

const ID_KEYS = new Set([
  "draftId",
  "versionId",
  "requestId",
  "keyId",
  "apiKeyId",
  "id",
  "userCode",
  "deviceCode",
  "apiKey",
  "key",
  "token",
  "secret",
]);
const STAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/gu;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Learn id-like values, walking keys in sorted order so both sides label them alike. */
const learn = (side: Side, value: unknown): void => {
  if (Array.isArray(value)) {
    for (const item of value) learn(side, item);
    return;
  }
  if (!isRecord(value)) return;
  for (const name of Object.keys(value).sort()) {
    const item = value[name];
    if (ID_KEYS.has(name) && typeof item === "string" && item.length >= 6 && !side.ids.has(item)) {
      side.ids.set(item, `<${name}-${side.ids.size}>`);
    }
    learn(side, item);
  }
};

export const scrub = (side: Side, text: string): string => {
  let out = text;
  for (const [raw, label] of [...side.ids].sort((a, b) => b[0].length - a[0].length))
    out = out.replaceAll(raw, label);
  return out
    .replaceAll(`127.0.0.1:${side.server.port}`, "<server>")
    .replaceAll(`127.0.0.1:${side.server.proxyPort}`, "<proxy>")
    .replaceAll(side.home, "<home>")
    .replaceAll(side.work, "<work>")
    .replace(STAMP, "<time>");
};

const scrubValue = (side: Side, value: unknown): unknown => {
  if (typeof value === "string") return scrub(side, value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(side, item));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [scrub(side, name), scrubValue(side, item)]),
    );
  return value;
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface Result extends Out {
  /** The parsed JSON of stdout, or `undefined` when stdout is not one JSON value. */
  readonly json: unknown;
}

export interface Observed {
  readonly code: number;
  readonly stdout: unknown;
  readonly stderr: string;
}

const observe = (side: Side, out: Out): readonly [Result, Observed] => {
  const parsed = decodeJson(out.stdout);
  const json = Option.getOrUndefined(parsed);
  if (json !== undefined) learn(side, json);
  return [
    { ...out, json },
    {
      code: out.code,
      stdout: json === undefined ? scrub(side, out.stdout) : scrubValue(side, json),
      stderr: scrub(side, out.stderr),
    },
  ];
};

export interface Pair {
  readonly python: Result;
  readonly node: Result;
}

export type Args = ReadonlyArray<string> | ((side: Side) => ReadonlyArray<string>);

/** Run the same command on both sides and return both results. The caller compares them. */
export const runBoth = (
  sides: { readonly python: Side; readonly node: Side },
  args: Args,
  options: RunOptions = {},
): Effect.Effect<{ readonly pair: Pair; readonly seen: readonly [Observed, Observed] }> =>
  Effect.gen(function* () {
    const list = (side: Side) => (typeof args === "function" ? args(side) : args);
    const py = yield* exec(sides.python, list(sides.python), options);
    const nd = yield* exec(sides.node, list(sides.node), options);
    const [pyResult, pySeen] = observe(sides.python, py);
    const [ndResult, ndSeen] = observe(sides.node, nd);
    return { pair: { python: pyResult, node: ndResult }, seen: [pySeen, ndSeen] as const };
  });

/** Write the same file on both sides. */
export const putBoth = (
  sides: { readonly python: Side; readonly node: Side },
  path: string,
  content: string | Uint8Array,
): void => {
  for (const side of [sides.python, sides.node]) {
    const file = join(side.work, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
};

/** A string field of a result's JSON, such as `draftId`. */
export const field = (result: Result, name: string): string => {
  const value = isRecord(result.json) ? result.json[name] : undefined;
  return typeof value === "string" ? value : "";
};
