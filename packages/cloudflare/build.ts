/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor -- a build script: it runs once in Node and fails by throwing */
/**
 * Build the Worker: `src/worker.ts` to `dist/worker.js`, one ES module for workerd.
 *
 * The server reads three folders of data with `node:fs` at import time: `tailplan_web/static`,
 * `tailplan_themes` and `tailplan_ui`. workerd has no disk, so this build bakes those folders into
 * the bundle and stands a read-only `node:fs` in front of them. The shim answers the five calls that
 * those modules make (`readFileSync`, `readdirSync`, `statSync`, `lstatSync`, `existsSync`) and
 * nothing else. `import.meta.dirname` and `import.meta.filename` become the original absolute
 * paths, which are the keys of the baked tree. The dashboard script is built here with esbuild and
 * joins as the virtual module `pressbed:dashboard`.
 *
 * The Node-only seams are stubbed, not loaded: `store/node-layer.ts` (disk and Node SQLite),
 * `@effect/platform-node` and `node:dns` (the OIDC client has a Fetch transport for the Worker).
 */
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Plugin } from "esbuild";
import { buildDashboardBundle } from "../server/src/dashboard/bundle.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const outfile = join(here, "dist", "worker.js");

/** The data that the server reads from disk, as roots relative to the repository. */
const EMBEDDED_ROOTS: ReadonlyArray<string> = [
  "tailplan_web/static",
  "tailplan_themes",
  "tailplan_ui",
  "packages/ui/src/html5-entities.json",
];
const EMBEDDED_EXTENSIONS = new Set([".css", ".json", ".html", ".svg", ".woff2", ".txt"]);

const listFiles = (path: string): ReadonlyArray<string> =>
  statSync(path).isDirectory()
    ? readdirSync(path)
        .sort()
        .flatMap((entry) => listFiles(join(path, entry)))
    : [path];

/** Every embedded file as `absolute path -> base64`, and every folder as `absolute path -> names`. */
const embedTree = () => {
  const files: Record<string, string> = {};
  const dirs: Record<string, Array<string>> = {};
  const addDir = (dir: string, name: string): void => {
    const names = dirs[dir] ?? [];
    if (!names.includes(name)) names.push(name);
    dirs[dir] = names;
  };
  for (const root of EMBEDDED_ROOTS) {
    const absolute = join(repo, root);
    for (const file of listFiles(absolute)) {
      if (!EMBEDDED_EXTENSIONS.has(extname(file))) continue;
      files[file] = readFileSync(file).toString("base64");
      let child = file;
      while (child !== repo && child.startsWith(repo + sep)) {
        const parent = dirname(child);
        addDir(parent, child.slice(parent.length + 1));
        child = parent;
      }
    }
  }
  for (const names of Object.values(dirs)) names.sort();
  return { files, dirs };
};

/** The read-only `node:fs`. A path that is not baked is `ENOENT`, as a missing file would be. */
const fsShim = (): string => {
  const { files, dirs } = embedTree();
  return `
import { Buffer } from "node:buffer";
const FILES = ${JSON.stringify(files)};
const DIRS = ${JSON.stringify(dirs)};
const clean = (path) => String(path).replace(/\\/+$/u, "");
const missing = (path, call) =>
  Object.assign(new Error("ENOENT: no such file or directory, " + call + " '" + path + "'"), {
    code: "ENOENT",
  });
const entry = (path) => {
  const key = clean(path);
  if (Object.hasOwn(FILES, key)) {
    const size = Math.floor((FILES[key].length * 3) / 4) - (FILES[key].endsWith("==") ? 2 : FILES[key].endsWith("=") ? 1 : 0);
    return { kind: "file", size };
  }
  if (Object.hasOwn(DIRS, key)) return { kind: "dir", size: 0 };
  return undefined;
};
const stats = ({ kind, size }) => ({
  size,
  mtimeMs: 0,
  isFile: () => kind === "file",
  isDirectory: () => kind === "dir",
  isSymbolicLink: () => false,
});
export const existsSync = (path) => entry(path) !== undefined;
export const statSync = (path, options) => {
  const found = entry(path);
  if (found !== undefined) return stats(found);
  if (options !== undefined && options.throwIfNoEntry === false) return undefined;
  throw missing(path, "stat");
};
export const lstatSync = (path, options) => {
  const found = entry(path);
  if (found !== undefined) return stats(found);
  if (options !== undefined && options.throwIfNoEntry === false) return undefined;
  throw missing(path, "lstat");
};
export const readdirSync = (path) => {
  const key = clean(path);
  if (!Object.hasOwn(DIRS, key)) throw missing(path, "scandir");
  return [...DIRS[key]];
};
export const readFileSync = (path, options) => {
  const key = clean(path);
  if (!Object.hasOwn(FILES, key)) throw missing(path, "open");
  const bytes = Buffer.from(FILES[key], "base64");
  const encoding = typeof options === "string" ? options : options === undefined ? undefined : options.encoding;
  return encoding === undefined || encoding === null ? bytes : bytes.toString(encoding);
};
export default { existsSync, statSync, lstatSync, readdirSync, readFileSync };
`;
};

const STUBS: Readonly<Record<string, string>> = {
  "node:dns": `export const lookup = () => { throw new Error("node:dns is not available in a Worker"); };`,
  "@effect/platform-node": `
    const unavailable = new Proxy({}, { get: () => () => { throw new Error("@effect/platform-node is not available in a Worker"); } });
    export const NodeHttpClient = unavailable;
    export const NodeServices = unavailable;
    export const NodeRuntime = unavailable;
  `,
  "store/node-layer": `export const nodeStoreLayer = () => { throw new Error("The Node store is not available in a Worker"); };`,
};

const stubKey = (path: string): string | undefined => {
  if (path === "node:dns" || path === "@effect/platform-node") return path;
  return /(^|[/\\])node-layer\.ts$/u.test(path) ? "store/node-layer" : undefined;
};

const workerPlugin = (dashboard: string): Plugin => ({
  name: "pressbed-worker",
  setup(builder) {
    builder.onResolve({ filter: /^node:fs$/ }, () => ({
      path: "node:fs",
      namespace: "pressbed-fs",
    }));
    builder.onLoad({ filter: /.*/, namespace: "pressbed-fs" }, () => ({
      contents: fsShim(),
      loader: "js",
    }));
    builder.onResolve({ filter: /^pressbed:dashboard$/ }, () => ({
      path: "pressbed:dashboard",
      namespace: "pressbed-dashboard",
    }));
    builder.onLoad({ filter: /.*/, namespace: "pressbed-dashboard" }, () => ({
      contents: `
        const text = ${JSON.stringify(dashboard)};
        export const dashboardBundle = () => new TextEncoder().encode(text);
      `,
      loader: "js",
    }));
    builder.onResolve({ filter: /^(node:dns|@effect\/platform-node)$/ }, (args) => ({
      path: args.path,
      namespace: "pressbed-stub",
    }));
    builder.onResolve({ filter: /node-layer\.ts$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path),
      namespace: "pressbed-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "pressbed-stub" }, (args) => {
      const key = stubKey(args.path);
      return {
        contents: key === undefined ? "export {};" : (STUBS[key] ?? "export {};"),
        loader: "js",
      };
    });
    // The repository's own sources find their data next to themselves.
    builder.onLoad({ filter: /\.ts$/, namespace: "file" }, (args) => {
      const source = readFileSync(args.path, "utf8");
      if (!source.includes("import.meta.dirname") && !source.includes("import.meta.filename")) {
        return undefined;
      }
      return {
        contents: source
          .replaceAll("import.meta.dirname", JSON.stringify(dirname(args.path)))
          .replaceAll("import.meta.filename", JSON.stringify(args.path)),
        loader: "ts",
        resolveDir: dirname(args.path),
      };
    });
  },
});

export const buildWorker = async (): Promise<string> => {
  const dashboard = new TextDecoder().decode(buildDashboardBundle());
  mkdirSync(dirname(outfile), { recursive: true });
  const result = await build({
    entryPoints: [join(here, "src", "worker.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "production", "import"],
    mainFields: ["module", "main"],
    external: ["node:*", "cloudflare:*"],
    legalComments: "none",
    charset: "utf8",
    sourcemap: false,
    minify: true,
    metafile: true,
    logLevel: "warning",
    plugins: [workerPlugin(dashboard)],
  });
  writeFileSync(
    join(here, "dist", "meta.json"),
    JSON.stringify({ inputs: Object.keys(result.metafile.inputs).length }),
  );
  return outfile;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = await buildWorker();
  const size = statSync(file).size;
  console.log(`${relative(repo, file)} ${(size / 1024).toFixed(0)} KiB`);
}
