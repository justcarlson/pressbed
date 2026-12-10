/**
 * Build the standalone `pressbed` command: one ESM file for Node 24 or newer, with every code
 * dependency inside it. The file is `npm/bin/pressbed.mjs` and is committed to git. Run it with
 * `pnpm run build:cli`.
 *
 * The theme and UI packages read CSS and JSON from the repository at run time. In the bundle they
 * read the same files from the installed npm package, two folders above `npm/bin/`. The root
 * `package.json` `files` list ships those files. The skill text is read from `skills/` the same way.
 */
import { build } from "esbuild";
import type { Plugin } from "esbuild";
import { chmod, readFile, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, "..", "..");
const outfile = join(repo, "npm", "bin", "pressbed.mjs");

/** Replace `import.meta.dirname` in the two packages that read repository data. */
const assetRoot: Plugin = {
  name: "pressbed-asset-root",
  setup(pluginBuild) {
    pluginBuild.onLoad(
      { filter: /[\\/]packages[\\/](ui|themes)[\\/]src[\\/].*\.ts$/ },
      async (args) => {
        const source = await readFile(args.path, "utf8");
        if (!source.includes("import.meta.dirname")) return undefined;
        const folder = args.path
          .slice(repo.length + 1)
          .split(sep)
          .slice(0, -1)
          .join("/");
        return {
          contents: source.replaceAll(
            "import.meta.dirname",
            `(__pbAssets + ${JSON.stringify(`/${folder}`)})`,
          ),
          loader: "ts",
          resolveDir: dirname(args.path),
        };
      },
    );
  },
};

await build({
  entryPoints: [join(root, "src", "bin.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minify: false,
  legalComments: "none",
  logLevel: "warning",
  plugins: [assetRoot],
  // The first line of `src/bin.ts` is the shebang. esbuild keeps it on line 1.
  banner: {
    js: [
      'import { createRequire as __pbCreateRequire } from "node:module";',
      'import { fileURLToPath as __pbFileURLToPath } from "node:url";',
      "const require = __pbCreateRequire(import.meta.url);",
      'const __pbAssets = __pbFileURLToPath(new URL("../..", import.meta.url)).replace(/[\\\\/]$/u, "");',
    ].join("\n"),
  },
});
await chmod(outfile, 0o755);
const size = (await stat(outfile)).size;
process.stdout.write(`built ${outfile} (${(size / 1024).toFixed(0)} KiB)\n`);
