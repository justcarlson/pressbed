/** The dashboard script, baked into the Worker bundle by `build.ts`. */
declare module "pressbed:dashboard" {
  export const dashboardBundle: () => Uint8Array;
}

/** The artifact browser files by their path under `/_/`, baked in by `build.ts`. */
declare module "pressbed:artifacts" {
  export const artifactFiles: () => ReadonlyMap<string, Uint8Array>;
}

/**
 * The build id that `build.ts` bakes in through esbuild `define`: a git commit or a source digest.
 * It is not defined when the sources run unbundled, so always guard it with `typeof`.
 */
declare const __PRESSBED_WORKER_BUILD_ID__: string | undefined;
