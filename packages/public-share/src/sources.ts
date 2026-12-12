/**
 * Where a document comes from: a local file, a local folder, or a private Pressbed draft that is
 * fetched over authenticated HTTP.
 *
 * A draft fetch sends the API key only to the server the operator named. A draft URL must be on
 * that same server, so a pasted link can never send the key somewhere else.
 */
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import type { SourcePage } from "./html-prep.ts";
import { PrepError } from "./schema.ts";

const fail = (message: string) => new PrepError({ message });
const isPrepError = Schema.is(PrepError);

const PAGE_EXTENSIONS = new Set([".html", ".htm", ".md", ".markdown", ".txt"]);
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_SOURCE_FILES = 200;
const MAX_DEPTH = 6;
const SKIPPED_FOLDERS = new Set(["node_modules"]);
const DRAFT_REF_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
};

const tryFs = <A>(run: () => Promise<A>, error: () => PrepError): Effect.Effect<A, PrepError> =>
  Effect.tryPromise({ try: run, catch: error });

const readPage = (path: string, relative: string): Effect.Effect<SourcePage, PrepError> => {
  const unreadable = () => fail(`The file ${relative} cannot be read, or it is larger than 5 MiB.`);
  return tryFs(() => lstat(path), unreadable).pipe(
    Effect.filterOrFail((info) => info.isFile() && info.size <= MAX_SOURCE_BYTES, unreadable),
    Effect.andThen(tryFs(() => readFile(path, "utf8"), unreadable)),
    Effect.map((content) => ({ path: relative, content })),
  );
};

const walkFailed = () =>
  fail(`The folder cannot be read, or it holds more than ${MAX_SOURCE_FILES} pages.`);

/**
 * Collect the page files under `root`, sorted per folder. `lstat` does not follow a symbolic link,
 * so a link (which could point out of the folder) is neither a folder nor a file and is skipped.
 */
const walk = (
  root: string,
  relative: string,
  depth: number,
  out: string[],
): Effect.Effect<void, PrepError> =>
  Effect.gen(function* () {
    const names = yield* tryFs(() => readdir(join(root, relative)), walkFailed);
    for (const name of names.sort()) {
      if (name.startsWith(".") || SKIPPED_FOLDERS.has(name)) continue;
      const next = posix.join(relative, name);
      const info = yield* tryFs(() => lstat(join(root, next)), walkFailed);
      if (info.isDirectory()) {
        if (depth < MAX_DEPTH) yield* walk(root, next, depth + 1, out);
      } else if (info.isFile() && PAGE_EXTENSIONS.has(extensionOf(name))) {
        out.push(next);
        if (out.length > MAX_SOURCE_FILES) return yield* walkFailed();
      }
    }
  });

/** What a local path is: a file, a folder or nothing. */
export const pathKind = (path: string): Effect.Effect<"file" | "directory" | "none"> =>
  Effect.tryPromise(() => lstat(path)).pipe(
    Effect.map((info) =>
      info.isDirectory() ? ("directory" as const) : info.isFile() ? ("file" as const) : "none",
    ),
    Effect.orElseSucceed(() => "none" as const),
  );

/** Read a `.html`, `.md` or `.txt` file, or every such file in a folder. */
export const readLocalSources = (
  path: string,
): Effect.Effect<ReadonlyArray<SourcePage>, PrepError> =>
  Effect.gen(function* () {
    const kind = yield* pathKind(path);
    if (kind === "none") return yield* fail("The source path is not a file or a folder.");
    if (kind === "file") {
      if (!PAGE_EXTENSIONS.has(extensionOf(path))) {
        return yield* fail("The source must be an .html, .md or .txt file, or a folder of them.");
      }
      return [yield* readPage(path, basename(path))];
    }
    const names: string[] = [];
    yield* walk(path, "", 0, names);
    if (names.length === 0) return yield* fail("The folder holds no .html, .md or .txt file.");
    return yield* Effect.forEach(names, (name) => readPage(join(path, name), name), {
      concurrency: 8,
    });
  });

// --- Private drafts ----------------------------------------------------------------------------

const DraftSource = Schema.Struct({
  pages: Schema.Array(Schema.Struct({ path: Schema.String, html: Schema.String })),
});

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Check a server URL. It must use HTTPS. Plain HTTP works only for a loopback host. */
export const normalizeServer = (value: string): Effect.Effect<URL, PrepError> =>
  Effect.gen(function* () {
    const url = yield* Effect.try({
      try: () => new URL(value),
      catch: () => fail("The server URL is not valid."),
    });
    const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !loopbackHttp) {
      return yield* fail(
        "The server URL must use HTTPS. Plain HTTP works only for a loopback host.",
      );
    }
    if (url.username !== "" || url.password !== "")
      return yield* fail("The server URL must not hold a login.");
    return url;
  });

/** A draft id, a custom slug, or a `/d/<ref>` link on the named server. */
export const parseDraftRef = (value: string, server: URL): Effect.Effect<string, PrepError> =>
  Effect.gen(function* () {
    const raw = value.trim();
    let ref = raw.toLowerCase();
    if (raw.includes("://")) {
      const link = yield* Effect.try({
        try: () => new URL(raw),
        catch: () => fail("The draft link is not valid."),
      });
      if (link.origin !== server.origin) {
        return yield* fail("The draft link is not on the configured Pressbed server.");
      }
      const prefix = server.pathname.replace(/\/+$/u, "");
      const match = /^\/d\/([^/]+)/u.exec(link.pathname.slice(prefix.length));
      if (match?.[1] === undefined) return yield* fail("The link is not a Pressbed draft link.");
      ref = match[1].toLowerCase();
    }
    if (!DRAFT_REF_RE.test(ref)) return yield* fail("The draft reference is not valid.");
    return ref;
  });

export interface DraftAccess {
  /** The Pressbed server, for example `https://pressbed.example.com`. */
  readonly server: string;
  readonly apiKey: string;
}

const STATUS_MESSAGES = new Map([
  [401, "The server refused the API key for this draft."],
  [403, "The server refused the API key for this draft."],
  [404, "The server has no such draft."],
]);

/** Fetch the source pages of a private draft. The bearer key goes only to `access.server`. */
export const fetchDraftSources = (
  value: string,
  access: DraftAccess,
): Effect.Effect<ReadonlyArray<SourcePage>, PrepError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const server = yield* normalizeServer(access.server);
    const ref = yield* parseDraftRef(value, server);
    if (access.apiKey.trim() === "")
      return yield* fail("No Pressbed API key is set for the draft fetch.");
    const base = server.href.replace(/\/+$/u, "");
    const request = HttpClientRequest.get(`${base}/api/drafts/${ref}/source`).pipe(
      HttpClientRequest.bearerToken(access.apiKey.trim()),
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const body = yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* client.execute(request);
        const refused = STATUS_MESSAGES.get(response.status);
        if (refused !== undefined) return yield* fail(refused);
        if (response.status < 200 || response.status >= 300) {
          return yield* fail(`The server answered with status ${response.status}.`);
        }
        return yield* response.json;
      }),
    ).pipe(
      Effect.mapError((error) =>
        isPrepError(error) ? error : fail("The draft fetch failed before it got an answer."),
      ),
    );
    const source = yield* Schema.decodeUnknownEffect(DraftSource)(body).pipe(
      Effect.mapError(() => fail("The server returned a draft in an unexpected shape.")),
    );
    if (source.pages.length === 0) return yield* fail("The draft has no pages.");
    return source.pages.map((page) => ({ path: page.path, content: page.html }));
  });
