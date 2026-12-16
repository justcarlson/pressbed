/* oxlint-disable executor/no-json-parse,executor/no-promise-reject,executor/no-try-catch-or-throw -- process and filesystem boundary: it runs the t3 binary and reads its files; failures become typed T3 failures */
/**
 * Find the T3 binary and the T3 server URL without trusting `PATH`.
 *
 * The binary is `<t3 home>/runtime/versions/<activeVersion>/t3`. `activeVersion` comes from
 * `<t3 home>/runtime/service-state.json`. Every step of the path must be a plain folder or file
 * that the user or root owns and nobody else can write.
 */
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

export type BinaryProblem =
  | "absent"
  | "invalid_state"
  | "unsafe_path"
  | "not_executable"
  | "bad_version";

export type ResolvedBinary =
  | { readonly ok: true; readonly bin: string }
  | { readonly ok: false; readonly reason: BinaryProblem; readonly detail: string };

const VERSION_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/u;
const STATE_LIMIT = 64 * 1024;

const missing = (thrown: unknown): boolean =>
  typeof thrown === "object" &&
  thrown !== null &&
  "code" in thrown &&
  (thrown.code === "ENOENT" || thrown.code === "ENOTDIR");

const effectiveUid = (): number => process.geteuid?.() ?? -1;

/** Owned by the user or root, and not writable by group or others. */
const safeOwnerAndMode = (info: { readonly uid: number; readonly mode: number }): boolean =>
  (info.uid === 0 || info.uid === effectiveUid()) && (info.mode & 0o022) === 0;

export const t3Home = (env: Readonly<Record<string, string | undefined>>, home: string): string => {
  const set = env["T3CODE_HOME"];
  return set !== undefined && set !== "" ? set : join(home, ".t3");
};

const fail = (reason: BinaryProblem, detail: string): ResolvedBinary => ({
  ok: false,
  reason,
  detail,
});

export const resolveT3Bin = (home: string): ResolvedBinary => {
  const statePath = join(home, "runtime", "service-state.json");
  let text: string;
  try {
    const info = lstatSync(statePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      return fail("invalid_state", "service-state.json is not a plain file");
    }
    if (info.size > STATE_LIMIT || !safeOwnerAndMode(info)) {
      return fail("unsafe_path", "service-state.json has the wrong size, owner or mode");
    }
    text = readFileSync(statePath, "utf8");
  } catch (thrown) {
    return missing(thrown)
      ? fail("absent", "no T3 service state")
      : fail("invalid_state", "service-state.json cannot be read");
  }
  let version: unknown;
  try {
    const parsed: unknown = JSON.parse(text);
    version =
      typeof parsed === "object" && parsed !== null && "activeVersion" in parsed
        ? parsed.activeVersion
        : undefined;
  } catch {
    return fail("invalid_state", "service-state.json is not JSON");
  }
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    return fail("bad_version", "activeVersion is not a plain version");
  }
  const versions = join(home, "runtime", "versions");
  const bin = join(versions, version, "t3");
  // Every folder from the T3 home down to the binary must be plain and private to its owner.
  const parts = [home, join(home, "runtime"), versions, join(versions, version)];
  try {
    for (const part of parts) {
      const info = lstatSync(part);
      if (!info.isDirectory() || info.isSymbolicLink() || !safeOwnerAndMode(info)) {
        return fail("unsafe_path", "a folder on the path to the binary is not safe");
      }
    }
    const info = lstatSync(bin);
    if (!info.isFile() || info.isSymbolicLink() || !safeOwnerAndMode(info)) {
      return fail("unsafe_path", "the binary is not a plain file that only its owner can write");
    }
    if ((info.mode & 0o111) === 0) return fail("not_executable", "the binary cannot run");
    const real = realpathSync(bin);
    if (!real.startsWith(`${realpathSync(versions)}${sep}`) || !real.endsWith(`${sep}t3`)) {
      return fail("unsafe_path", "the binary leaves the versions folder");
    }
  } catch (thrown) {
    return missing(thrown)
      ? fail("absent", "the active T3 binary is missing")
      : fail("unsafe_path", "the path to the binary cannot be checked");
  }
  return { ok: true, bin };
};

/** The one place a node starts a program: an absolute path, an argv array, no shell. */
export interface RunOptions {
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string>>;
  readonly maxBytes?: number;
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
}

export const runBinary = (
  bin: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const limit = options.maxBytes ?? 1024 * 1024;
    const child = spawn(bin, [...args], {
      shell: false,
      env: { ...options.env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < limit) stdout += chunk.slice(0, limit - stdout.length);
    });
    child.on("error", (thrown) => {
      clearTimeout(timer);
      reject(thrown);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
  });

/** The child gets a small fixed environment. It is not a lookup path for the binary. */
export const childEnv = (
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): Record<string, string> => {
  const out: Record<string, string> = {
    HOME: home,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: env["LANG"] ?? "C.UTF-8",
  };
  for (const name of ["TMPDIR", "T3CODE_HOME", "XDG_RUNTIME_DIR"] as const) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
};

export const DEFAULT_T3_URL = "http://127.0.0.1:3773";

/** A loopback http(s) URL with no user, query or fragment, as its origin; otherwise undefined. */
export const loopbackOrigin = (value: string): string | undefined => {
  try {
    const url = new URL(value);
    const host = url.hostname;
    const loopback = host === "127.0.0.1" || host === "[::1]" || host === "localhost";
    if (!["http:", "https:"].includes(url.protocol) || !loopback) return undefined;
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
};

export type UrlChoice =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly detail: string };

/**
 * The URL of the T3 server: the configured one, else what `t3 mcp url --json` says, else the default.
 * A configured URL that is not loopback is an error and never falls through.
 */
export const discoverT3Url = async (
  configured: string,
  binary: ResolvedBinary,
  env: Readonly<Record<string, string>>,
): Promise<UrlChoice> => {
  if (configured !== "") {
    const origin = loopbackOrigin(configured);
    return origin === undefined
      ? { ok: false, detail: "PRESSBED_NODE_T3_URL must be a loopback http(s) URL" }
      : { ok: true, url: origin };
  }
  if (binary.ok) {
    try {
      const result = await runBinary(binary.bin, ["mcp", "url", "--json"], {
        timeoutMs: 5000,
        env,
      });
      if (result.code === 0) {
        const parsed: unknown = JSON.parse(result.stdout);
        const url =
          typeof parsed === "object" && parsed !== null && "url" in parsed ? parsed.url : undefined;
        const origin = typeof url === "string" ? loopbackOrigin(url) : undefined;
        if (origin !== undefined) return { ok: true, url: origin };
      }
    } catch {
      // The default stands.
    }
  }
  return { ok: true, url: DEFAULT_T3_URL };
};
