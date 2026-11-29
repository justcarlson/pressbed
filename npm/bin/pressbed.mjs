#!/usr/bin/env node
// Zero-dependency launcher. It runs pressbed_cli.py with Python 3.9+ or with uv.
// PRESSBED_PYTHON (or the legacy TAILPLAN_PYTHON) names a Python 3.9+ to use first.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cli = join(root, "pressbed_cli.py");
const isWindows = process.platform === "win32";
const MISSING = 69;
const HINT = "Python 3.9+ or uv is required. Install uv: https://docs.astral.sh/uv/";
const PROBE = "import sys; sys.stdout.write('%d.%d' % sys.version_info[:2])";

function run(command, args) {
  return spawnSync(command, args, { encoding: "utf8", windowsHide: true });
}

// The Windows Store stub sits directly in Microsoft\WindowsApps and only opens the Store.
function isStoreStub(path) {
  return /[\\/]Microsoft[\\/]WindowsApps$/i.test(dirname(path));
}

// Walk PATH ourselves. A bare command name would search the current folder first on
// Windows, and a first old python3 would hide a newer one later on PATH.
function expand(name) {
  const file = isWindows ? `${name}.exe` : name;
  const found = [];
  for (const entry of (process.env.PATH || process.env.Path || "").split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    const full = join(entry, file);
    if (isStoreStub(full) || !existsSync(full) || found.includes(full)) continue;
    found.push(full);
  }
  return found.map((path) => [path]);
}

function versionAtLeast(text, major, minor) {
  const match = /^(\d+)\.(\d+)$/.exec((text || "").trim());
  if (!match) return false;
  const [found, foundMinor] = [Number(match[1]), Number(match[2])];
  return found > major || (found === major && foundMinor >= minor);
}

function findPython() {
  const chosen = process.env.PRESSBED_PYTHON || process.env.TAILPLAN_PYTHON;
  const candidates = [...(chosen ? [[chosen]] : []), ...expand("python3"), ...expand("python")];
  if (isWindows) candidates.push(["py", "-3"]);
  for (const [command, ...prefix] of candidates) {
    const probe = run(command, [...prefix, "-c", PROBE]);
    if (probe.status === 0 && versionAtLeast(probe.stdout, 3, 9)) return [command, ...prefix];
  }
  return null;
}

function findUv() {
  for (const [path] of expand("uv")) {
    const probe = run(path, ["--version"]);
    if (!probe.error && probe.status === 0) return path;
  }
  return null;
}

function launch(command, args) {
  const pythonPath = process.env.PYTHONPATH ? root + delimiter + process.env.PYTHONPATH : root;
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env: { ...process.env, PYTHONPATH: pythonPath, PYTHONUTF8: "1" },
  });
  if (result.error) {
    console.error(`pressbed: could not start ${command}: ${result.error.message}`);
    return 1;
  }
  if (result.signal) return 128;
  return result.status ?? 1;
}

const argv = process.argv.slice(2);
const python = findPython();
if (python) {
  const [command, ...prefix] = python;
  process.exit(launch(command, [...prefix, cli, ...argv]));
}
const uv = findUv();
if (uv) {
  process.exit(launch(uv,["run", "--no-project", "--python", "3.11", cli, ...argv]));
}
console.error(HINT);
process.exit(MISSING);
