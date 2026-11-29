/**
 * Build the dashboard script. esbuild bundles `dashboard.ts` into one minified browser IIFE.
 * The bytes are the same on every run, so the asset URL can carry a hash of them.
 */
import { join } from "node:path";
import { buildSync } from "esbuild";

let cached: Uint8Array | undefined;

/** Return the bundled dashboard script as UTF-8 bytes. The first call builds it. */
export const dashboardBundle = (): Uint8Array => {
  if (cached !== undefined) return cached;
  const result = buildSync({
    entryPoints: [join(import.meta.dirname, "dashboard.ts")],
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    minify: true,
    legalComments: "none",
    sourcemap: false,
    write: false,
    charset: "utf8",
    logLevel: "silent",
  });
  const file = result.outputFiles[0];
  if (file === undefined) return new Uint8Array();
  cached = file.contents;
  return cached;
};
