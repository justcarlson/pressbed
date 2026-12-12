/**
 * Support for the black-box CLI contract suite. The CLI is the bundled Node command
 * (`npm/bin/pressbed.mjs`), run as a real subprocess against a real Pressbed server, with its own
 * `HOME` and working folder. Output is scrubbed of values that differ by design (ids, ports,
 * folders, times, secrets) and then held against the recorded contract in
 * `golden/cli.json`: exit code, stdout and stderr must match exactly.
 *
 * To accept an intended change in the contract, run the suite with `PRESSBED_CLI_GOLDEN=update`
 * and review the diff of `golden/cli.json`.
 */
import { Context, Effect, Layer, Option, Schema } from "effect";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assert } from "@effect/vitest";
import { tempDir } from "../../../server/test/support/harness.ts";
import { startServer, TOKEN } from "../../../server/test/support/blackbox.ts";
import type { Running } from "../../../server/test/support/blackbox.ts";

export { TOKEN };
export const REPO = join(import.meta.dirname, "..", "..", "..", "..");
export const BIN = join(REPO, "npm", "bin", "pressbed.mjs");
const GOLDEN_FILE = join(import.meta.dirname, "..", "golden", "cli.json");

export interface Side {
  readonly server: Running;
  readonly home: string;
  readonly work: string;
  readonly base: string;
  /** Raw value to placeholder, learned from earlier JSON output. */
  readonly ids: Map<string, string>;
}

export class Cli extends Context.Service<Cli, Side>()("pressbed/cli/Cli") {}

export const cliLayer = Layer.effect(
  Cli,
  Effect.gen(function* () {
    // oxlint-disable-next-line executor/no-effect-escape-hatch -- a server that will not start fails the whole suite
    const server = yield* startServer().pipe(Effect.orDie);
    const home = yield* tempDir;
    const work = yield* tempDir;
    return { server, home, work, base: `http://127.0.0.1:${server.port}`, ids: new Map() };
  }),
);

export interface Out {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Environment overrides. `null` removes a variable. */
  readonly env?: Readonly<Record<string, string | null>>;
  /** Send no server URL and no key by default. */
  readonly bare?: boolean;
  readonly stdin?: string;
  readonly cwd?: string;
}

/** Run one command line of the CLI as a real subprocess. */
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
      ...(options.bare === true ? {} : { PRESSBED_BASE_URL: side.base, PRESSBED_API_KEY: TOKEN }),
    };
    for (const [name, value] of Object.entries(options.env ?? {})) {
      if (value === null) delete env[name];
      else env[name] = value;
    }
    const child = spawn(process.execPath, [BIN, ...args], {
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

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Learn id-like values, walking keys in sorted order so the labels are stable. */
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

/** Parse and scrub one run. Learning ids here keeps the placeholder numbers in run order. */
export const observe = (side: Side, out: Out): readonly [Result, Observed] => {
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

// --- The recorded contract -----------------------------------------------------------------------

const UPDATE = process.env["PRESSBED_CLI_GOLDEN"] === "update";

type Golden = Record<string, unknown>;

const loadGolden = (): Golden => {
  if (!existsSync(GOLDEN_FILE)) return {};
  const parsed = Option.getOrUndefined(decodeJson(readFileSync(GOLDEN_FILE, "utf8")));
  return isRecord(parsed) ? { ...parsed } : {};
};

let golden: Golden | undefined;
const seenKeys = new Set<string>();

/** Hold a value against the recorded contract, or record it when updating. */
export const pin = (key: string, value: unknown): void => {
  assert.isFalse(seenKeys.has(key), `the contract key ${key} is used twice`);
  seenKeys.add(key);
  // Round trip through JSON so `undefined` and class instances compare as they are stored.
  const plain: unknown = Option.getOrNull(decodeJson(JSON.stringify(value) ?? "null"));
  if (UPDATE) {
    golden = { ...(golden ?? loadGolden()), [key]: plain };
    const sorted = Object.fromEntries(
      Object.entries(golden).sort(([a], [b]) => a.localeCompare(b)),
    );
    mkdirSync(dirname(GOLDEN_FILE), { recursive: true });
    writeFileSync(GOLDEN_FILE, `${JSON.stringify(sorted, null, 2)}\n`);
    return;
  }
  golden ??= loadGolden();
  assert.isTrue(
    key in golden,
    `no recorded contract for ${key}; run with PRESSBED_CLI_GOLDEN=update and review the diff`,
  );
  assert.deepStrictEqual(plain, golden[key], `${key}: output differs from the recorded contract`);
};

/** A string field of a result's JSON, such as `draftId`. */
export const field = (result: Result, name: string): string => {
  const value = isRecord(result.json) ? result.json[name] : undefined;
  return typeof value === "string" ? value : "";
};

/** Write a file in the working folder. */
export const put = (side: Side, path: string, content: string | Uint8Array): void => {
  const file = join(side.work, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
