/**
 * A scrubbed static copy of an artifact.
 *
 * The input is what the viewer may see: the files of one version and the public documents. The
 * output is a flat list of files that a plain web host can serve. Review comments, chat history,
 * per-user notes and server snapshots never get in, whatever the caller passes.
 */
import { Result } from "effect";
import { rewriteHtml } from "./html-edit.ts";
import { isPrivateDoc, isPrivatePath, RESERVED_NAMES, safePath } from "./paths.ts";
import { readerPage, type StaticData } from "./reader.ts";
import { buildZip } from "./zip.ts";

export interface ExportFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface ExportDoc {
  readonly path: string;
  readonly body: string;
}

export interface ExportInput {
  readonly title: string;
  readonly files: ReadonlyArray<ExportFile>;
  readonly docs: ReadonlyArray<ExportDoc>;
  /** The artifact's configured entry page. The single-file export prefers it to `index.html`. */
  readonly entry?: string | undefined;
}

export interface StaticExportError {
  readonly _tag: "StaticExportError";
  readonly reason: string;
}

export const staticFailure = (reason: string): Result.Result<never, StaticExportError> =>
  Result.fail({ _tag: "StaticExportError", reason });

/** What a page of the exported site may load: its own files and inline code. */
export const SITE_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'none'";

/** The `_headers` file of Cloudflare Pages and Netlify. It can set `frame-ancestors`; a meta tag cannot. */
export const HEADERS_FILE = `/*
  Content-Security-Policy: ${SITE_CSP}; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
`;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isHtml = (path: string): boolean => /\.html?$/iu.test(path);

/** The files that may ship, in path order. Fails on an unsafe, reserved or repeated path. */
export const scrubFiles = (
  files: ReadonlyArray<ExportFile>,
): Result.Result<ReadonlyArray<ExportFile>, StaticExportError> => {
  const kept = new Map<string, ExportFile>();
  for (const file of files) {
    const path = safePath(file.path);
    if (path === undefined) return staticFailure(`unsafe path: ${file.path}`);
    if (isPrivatePath(path)) continue;
    if ((RESERVED_NAMES as ReadonlyArray<string>).includes(path)) {
      return staticFailure(`reserved name: ${path}`);
    }
    if (kept.has(path)) return staticFailure(`duplicate path: ${path}`);
    kept.set(path, { path, bytes: file.bytes });
  }
  return Result.succeed([...kept.values()].sort((a, b) => (a.path < b.path ? -1 : 1)));
};

/** The data of the offline reader: only public documents, in path order. */
export const staticData = (input: ExportInput): Result.Result<StaticData, StaticExportError> => {
  const rows: Array<{ readonly id: string; readonly data: string }> = [];
  for (const doc of input.docs) {
    if (isPrivateDoc(doc.path)) continue;
    const path = safePath(doc.path);
    if (path === undefined) return staticFailure(`unsafe document path: ${doc.path}`);
    rows.push({ id: path, data: doc.body });
  }
  rows.sort((a, b) => (a.id < b.id ? -1 : 1));
  return Result.succeed({ title: input.title, rows });
};

/** The scrubbed file map of the site, with its reader, its `_headers` and its entry page. */
export const buildStaticSite = (
  input: ExportInput,
): Result.Result<ReadonlyArray<ExportFile>, StaticExportError> => {
  const scrubbed = scrubFiles(input.files);
  if (Result.isFailure(scrubbed)) return Result.fail(scrubbed.failure);
  const data = staticData(input);
  if (Result.isFailure(data)) return Result.fail(data.failure);

  const out: Array<ExportFile> = scrubbed.success.map((file) =>
    isHtml(file.path)
      ? {
          path: file.path,
          bytes: encoder.encode(
            rewriteHtml(decoder.decode(file.bytes), file.path, { csp: SITE_CSP }),
          ),
        }
      : file,
  );
  const reader = encoder.encode(readerPage(data.success));
  out.push(
    { path: "reader.html", bytes: reader },
    {
      path: "_headers",
      bytes: encoder.encode(HEADERS_FILE),
    },
  );
  if (!out.some((file) => file.path === "index.html"))
    out.push({ path: "index.html", bytes: reader });
  return Result.succeed(out.sort((a, b) => (a.path < b.path ? -1 : 1)));
};

/** The same site as one ZIP, byte for byte the same on every run. */
export const buildSiteZip = (input: ExportInput): Result.Result<Uint8Array, StaticExportError> => {
  const site = buildStaticSite(input);
  if (Result.isFailure(site)) return Result.fail(site.failure);
  const zip = buildZip(site.success);
  return Result.isFailure(zip) ? staticFailure(zip.failure.reason) : Result.succeed(zip.success);
};
