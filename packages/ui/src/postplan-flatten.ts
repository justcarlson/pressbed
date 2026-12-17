import { rewriteHtml } from "./html-edit.ts";

/** The Content-Security-Policy of an exported page that has no files beside it. */
export const INLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

/**
 * Flatten `html`, found at `from`, against `files`. This is the pure step that `--target=postplan`
 * of the bundler runs after the standalone bundle.
 */
export const flattenSingleHtml = (
  html: string,
  from: string,
  files: ReadonlyMap<string, Uint8Array>,
  tail?: string,
): string => rewriteHtml(html, from, { csp: INLINE_CSP, files, tail });
