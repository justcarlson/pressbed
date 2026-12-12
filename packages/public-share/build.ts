/**
 * Build the standalone `pressbed-public` command: one ESM file for Node 24 or newer, with every
 * code dependency inside it. Run it with `pnpm --filter @pressbed/public-share build`.
 *
 * The theme and UI packages read CSS and JSON from the repository at run time. The build copies
 * those few files to `dist/assets/` in the same layout, and points the packages at that folder,
 * so `dist/` can move to another machine as it is.
 */
import { build } from "esbuild";
import type { Plugin } from "esbuild";
import { chmod, cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, "..", "..");
const dist = join(root, "dist");
const outfile = join(dist, "pressbed-public.mjs");
const assets = join(dist, "assets");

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

await rm(dist, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await cp(join(repo, "packages", "ui", "assets"), join(assets, "packages", "ui", "assets"), {
  recursive: true,
});
await cp(join(repo, "tailplan_themes"), join(assets, "tailplan_themes"), { recursive: true });
await mkdir(join(assets, "packages", "ui", "src"), { recursive: true });
await cp(
  join(repo, "packages", "ui", "src", "html5-entities.json"),
  join(assets, "packages", "ui", "src", "html5-entities.json"),
);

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
      'const __pbAssets = __pbFileURLToPath(new URL("./assets", import.meta.url));',
    ].join("\n"),
  },
});
await chmod(outfile, 0o755);
const size = (await stat(outfile)).size;
process.stdout.write(
  `built ${outfile} (${(size / 1024).toFixed(0)} KiB) with assets in ${assets}\n`,
);
