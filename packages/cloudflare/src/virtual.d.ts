/** The dashboard script, baked into the Worker bundle by `build.ts`. */
declare module "pressbed:dashboard" {
  export const dashboardBundle: () => Uint8Array;
}
