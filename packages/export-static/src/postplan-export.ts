/**
 * One standalone HTML file for Postplan: the artifact's entry page with its styles, scripts and
 * images inlined, its data embedded and its reader attached.
 *
 * The page has no `<base>`, no external `<script src>` and no relative `<link href>`. User content
 * is never rewritten: a credential or a tailnet URL stays in the page, so the public-share scan,
 * which the caller must run on the result, blocks it.
 */
import { Result } from "effect";
import { newCssBudget, rewriteHtml } from "./html-edit.ts";
import { safePath } from "./paths.ts";
import { INLINE_CSP, readerPage, readerScripts } from "./reader.ts";
import {
  scrubFiles,
  staticData,
  staticFailure,
  type ExportInput,
  type StaticExportError,
} from "./site-export.ts";

const decoder = new TextDecoder();

const ENTRY = "index.html";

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

export const buildPostplanHtml = (input: ExportInput): Result.Result<string, StaticExportError> => {
  const scrubbed = scrubFiles(input.files);
  if (Result.isFailure(scrubbed)) return Result.fail(scrubbed.failure);
  const data = staticData(input);
  if (Result.isFailure(data)) return Result.fail(data.failure);
  const files = new Map(scrubbed.success.map((file) => [file.path, file.bytes] as const));
  const pages = [...files.keys()].filter((path) => /\.html?$/iu.test(path));
  const configured = input.entry === undefined ? undefined : safePath(input.entry);
  const path =
    configured !== undefined && files.has(configured)
      ? configured
      : files.has(ENTRY)
        ? ENTRY
        : pages[0];
  if (path === undefined) {
    return files.size > 0
      ? staticFailure("the artifact has no HTML page to export")
      : Result.succeed(readerPage(data.success));
  }
  const entry = files.get(path) ?? new Uint8Array(0);
  files.delete(path);
  const budget = newCssBudget();
  const page = rewriteHtml(decoder.decode(entry), path, {
    csp: INLINE_CSP,
    files,
    tail: readerScripts(data.success),
    budget,
  });
  return budget.exceeded
    ? staticFailure("the page's stylesheets import too much to flatten")
    : Result.succeed(page);
};
