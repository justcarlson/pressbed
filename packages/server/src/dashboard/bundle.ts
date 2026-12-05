/**
 * The dashboard script. esbuild bundles `dashboard.ts` into one minified browser IIFE.
 * The bytes are the same on every run, so the asset URL can carry a hash of them.
 *
 * A container cannot build at start-up: its filesystem is read-only and it has no need of esbuild.
 * `build.ts` writes the bundle at image build time, and `PRESSBED_DASHBOARD_BUNDLE` names that
 * file. With the variable set, a missing file is an error and esbuild never runs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";

/** The environment variable that names a bundle built ahead of time. */
export const PREBUILT_BUNDLE_ENV = "PRESSBED_DASHBOARD_BUNDLE";

/** The last bundle, keyed by the prebuilt path that made it ("" for a fresh build). */
let cached: { readonly source: string; readonly bytes: Uint8Array } | undefined;

/** Build the bundle with esbuild. Never reads or writes the cache. */
export const buildDashboardBundle = (): Uint8Array => {
  const result = buildSync({
    entryPoints: [join(import.meta.dirname, "dashboard.ts")],
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    conditions: ["production"],
    minify: true,
    legalComments: "none",
    sourcemap: false,
    write: false,
    charset: "utf8",
    logLevel: "silent",
  });
  const file = result.outputFiles[0];
  return file === undefined ? new Uint8Array() : file.contents;
};

/** Return the dashboard script as UTF-8 bytes: the prebuilt file when named, else a fresh build. */
export const dashboardBundle = (environ: NodeJS.ProcessEnv = process.env): Uint8Array => {
  const prebuilt = environ[PREBUILT_BUNDLE_ENV] ?? "";
  if (cached !== undefined && cached.source === prebuilt) return cached.bytes;
  const bytes = prebuilt === "" ? buildDashboardBundle() : new Uint8Array(readFileSync(prebuilt));
  cached = { source: prebuilt, bytes };
  return bytes;
};
