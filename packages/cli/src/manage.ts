/**
 * The management commands: auth, whoami, list, history, keys, disable, enable, delete, themes,
 * typography, check, favorite, unfavorite, download, share, tag, archive and unarchive.
 * The Python client is the reference for every message and every request.
 */
import { validateUpload } from "@pressbed/core/html-validator";
import { render } from "@pressbed/themes/render";
import { Duration, Effect } from "effect";
import { closeSync, constants, existsSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join, parse, relative, resolve, sep } from "node:path";
import { choice, flag, isParsed, many, one, opts, parseArgv } from "./args.ts";
import type { ArgSpec, OptSpec, Parsed } from "./args.ts";
import {
  CLI_VERSION,
  DRAFT_ID_RE,
  EXIT_USAGE,
  NetError,
  TAG_RE,
  attempt,
  badTag,
  configFailure,
  controlFree,
  emitFailure,
  emitJson,
  envVar,
  failure,
  formatBytes,
  isDirectory,
  isRec,
  isStr,
  isVersion,
  jsonOf,
  listOf,
  pagePathProblem,
  parseDraftRef,
  parseTags,
  plural,
  readUtf8,
  recOf,
  rstripSlash,
  resolveReal,
  shellQuote,
  slugProblem,
  strOf,
  taken,
  tryOption,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { bodyText, sendJson } from "./http.ts";
import {
  baseUrlFor,
  lookupApiKey,
  readCredentials,
  removeCredentials,
  saveBinding,
  saveCredentials,
  stateDir,
} from "./state.ts";
import {
  GRANT_ROLES,
  VISIBILITIES,
  errorDetail,
  grantsOf,
  loadFilesJson,
  readHtmlFolder,
} from "./upload.ts";
import type { Page } from "./upload.ts";

export const MANAGEMENT_COMMANDS: ReadonlySet<string> = new Set(
  "auth whoami list history keys disable enable delete trash restore purge themes typography check favorite unfavorite download share tag archive unarchive".split(
    " ",
  ),
);

const HELP = `usage: pressbed COMMAND [options]\nCommands: ${[...MANAGEMENT_COMMANDS].join(", ")}.\n`;

const GENERIC = "Request failed. Check credentials, configuration, and connectivity.";
/** What a key may do: read only, read and write, the write-only worker role, or an agent machine (node). */
const KEY_SCOPES = ["ro", "rw", "worker", "node"];
const LIST_VIEWS = ["active", "favorites", "living", "shared", "archived", "all"];
const LIST_SORTS = ["updated", "living", "favorited", "created", "title", "relevance"];

const generic = (): Failure => failure("management", GENERIC);

// --- Argument specs ------------------------------------------------------------------------------

const COMMON: ReadonlyArray<OptSpec> = [
  { names: ["--base-url", "--api-url"], kind: "one" },
  ...opts("flag", "json", "allow-insecure-http"),
];

const spec = (
  extra: ReadonlyArray<OptSpec> = [],
  positionals: ArgSpec["positionals"] = [],
): ArgSpec => ({ opts: [...COMMON, ...extra], positionals });

const DRAFT = [{ name: "draft" }];

/** The spec of each command, or of each `command action` for auth and keys. */
export const SPECS: Readonly<Record<string, ArgSpec>> = {
  whoami: spec(),
  themes: spec(),
  typography: spec(),
  list: spec([
    ...opts("one", "tag", "q", "repo", "limit", "offset", "page"),
    choice("view", LIST_VIEWS),
    choice("sort", LIST_SORTS),
    choice("dir", ["asc", "desc"]),
    ...opts("flag", "archived"),
  ]),
  tag: spec([...opts("many", "add", "remove"), ...opts("one", "set")], DRAFT),
  check: spec(opts("one", "slug", "files-json"), [{ name: "file", optional: true }]),
  disable: spec(opts("one", "reason"), DRAFT),
  ...Object.fromEntries(
    "history enable delete trash restore purge favorite unfavorite archive unarchive"
      .split(" ")
      .map((name) => [name, spec([], DRAFT)]),
  ),
  download: spec(opts("flag", "print-source"), DRAFT),
  share: spec(
    [
      choice("visibility", VISIBILITIES),
      choice("role", GRANT_ROLES),
      ...opts("one", "workspace"),
      ...opts(
        "many",
        "grant-email",
        "grant-tailscale",
        "grant-group",
        "revoke-email",
        "revoke-tailscale",
        "revoke-group",
      ),
    ],
    DRAFT,
  ),
  "auth login": spec([...opts("flag", "device"), ...opts("one", "client-name")]),
  "auth set": spec([], [{ name: "key", optional: true }]),
  "auth logout": spec(),
  "keys list": spec(),
  "keys create": spec([choice("scope", KEY_SCOPES)], [{ name: "name" }]),
  "keys revoke": spec([], [{ name: "key_id" }]),
};

const ACTIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  auth: ["login", "set", "logout"],
  keys: ["list", "create", "revoke"],
};

/** Turn `+tag` and `-tag` words of the tag command into `--add` and `--remove` options. */
export const rewriteTagTokens = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (argv[0] !== "tag") return argv;
  const valued = new Set(["--base-url", "--api-url", "--add", "--remove", "--set"]);
  const out: string[] = ["tag"];
  let afterValue = false;
  for (const token of argv.slice(1)) {
    if (afterValue) {
      out.push(token);
      afterValue = false;
    } else if (valued.has(token)) {
      out.push(token);
      afterValue = true;
    } else if (token.startsWith("+") && token.length > 1) out.push(`--add=${token.slice(1)}`);
    else if (token.startsWith("-") && !token.startsWith("--") && token.length > 1 && token !== "-h")
      out.push(`--remove=${token.slice(1)}`);
    else out.push(token);
  }
  return out;
};

// --- Requests ------------------------------------------------------------------------------------

export interface Req {
  readonly path: string;
  readonly method?: string | undefined;
  readonly payload?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** An empty string means no credential. */
  readonly token?: string | undefined;
  readonly optionalAuth?: boolean;
}

export type Request = (req: Req) => Effect.Effect<Rec, Failure | NetError>;

export const makeRequest =
  (ctx: Ctx, base: string): Request =>
  (req) =>
    Effect.gen(function* () {
      const bare = req.path === "/api/themes" || req.path === "/api/typography";
      const credential = bare
        ? ""
        : (req.token ??
          (yield* lookupApiKey(ctx, base).pipe(
            Effect.catchIf(
              (problem) => req.optionalAuth === true && problem.code === "missing_token",
              () => Effect.succeed(""),
            ),
          )));
      const reply = yield* sendJson(base + req.path, {
        method: req.method,
        token: credential,
        payload: req.payload,
        ...(req.headers === undefined ? {} : { headers: req.headers }),
      });
      const text = bodyText(reply);
      if (reply.status >= 300)
        return yield* configFailure(errorDetail(reply.status, text, credential).detail);
      const data = jsonOf(text);
      if (data === undefined) return yield* generic();
      if (!isRec(data)) return yield* configFailure("Server returned an invalid response.");
      return data;
    });

// --- Device login --------------------------------------------------------------------------------

export const defaultClientName = (): string =>
  `pressbed CLI on ${hostname().slice(0, 60) || "this computer"}`;

/** An API key is one printable token. */
export const keyIsSafe = (key: unknown): key is string =>
  isStr(key) && key !== "" && !/\s/u.test(key) && controlFree(key);

/** Run the browser approval flow. The result is the new API key. */
export const deviceLogin = (
  ctx: Ctx,
  request: (path: string, method: string, payload: Rec) => Effect.Effect<Rec, Failure>,
  clientName: string,
  onBadKey: () => Failure,
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const started = yield* request("/api/auth/cli/start", "POST", { clientName });
    const link = strOf(started["verificationUriComplete"]) ?? "";
    const userCode = strOf(started["userCode"]) ?? "";
    const deviceCode = strOf(started["deviceCode"]) ?? "";
    if (link === "" || userCode === "" || deviceCode === "")
      return yield* configFailure("The server did not start a sign-in. Check the server URL.");
    ctx.err(`Open ${link}\n`);
    ctx.err(`Check that the page shows code ${userCode}, then approve.\n`);
    let interval = Math.max(1, Math.trunc(Number(started["interval"] || 5)));
    const deadline = Date.now() + Math.trunc(Number(started["expiresIn"] || 600)) * 1000;
    while (Date.now() < deadline) {
      yield* Effect.sleep(Duration.millis(interval * 1000));
      const result = yield* request("/api/auth/cli/poll", "POST", { deviceCode }).pipe(
        Effect.mapError((problem) => {
          const lowered = problem.message.toLowerCase();
          if (lowered.includes("denied"))
            return configFailure("Sign-in was denied in the browser.");
          if (problem.message.includes("410") || lowered.includes("expired"))
            return configFailure("The sign-in code expired or was used. Start again.");
          return problem;
        }),
      );
      const key = result["apiKey"];
      if (result["ok"] === true && isStr(key) && key !== "") {
        if (!keyIsSafe(key)) return yield* onBadKey();
        return key;
      }
      if (result["status"] === "slow_down") interval += 5;
    }
    return yield* configFailure("The sign-in code expired. Start again.");
  });

// --- Dispatch helpers ----------------------------------------------------------------------------

interface Job {
  readonly ctx: Ctx;
  readonly name: string;
  readonly action: string | undefined;
  readonly parsed: Parsed;
  readonly base: string;
  readonly json: boolean;
  readonly request: Request;
}

type Handler = (job: Job) => Effect.Effect<number, Failure | NetError>;

const call = (job: Job, path: string, method = "GET", payload?: unknown, token?: string) =>
  job.request({ path, method, payload, token });

const draftRef = (job: Job) => parseDraftRef(job.parsed.pos[0] ?? "", job.base);

const listText = (ctx: Ctx, drafts: ReadonlyArray<unknown>): void => {
  const out = (text: string): void => ctx.out(`${text}\n`);
  for (const item of drafts) {
    const draft = recOf(item);
    const repo =
      [strOf(draft["repoOrg"]), strOf(draft["repoName"])]
        .filter((part) => part !== undefined && part !== "")
        .join("/") || "No repository";
    out(
      `${draft["favorite"] ? "★ " : ""}${String(draft["title"])}${draft["archived"] ? " [archived]" : ""}\n  ${repo} · v${String(draft["latestVersionNumber"])} · ${String(draft["versionCount"])} versions · ${String(draft["updatedAt"])}`,
    );
    const tags = listOf(draft["tags"]);
    if (tags.length > 0) out(`  ${tags.map((tag) => `#${String(tag)}`).join(" ")}`);
    out(`  ${strOf(draft["shareUrl"]) || String(draft["publicUrl"])}`);
    if (draft["description"]) out(`  ${String(draft["description"])}`);
  }
  if (drafts.length === 0) out("No drafts yet. Publish with: pressbed upload FILE");
};

/** Print a result: JSON, the draft list, its message, or the whole result. */
const done = (job: Job, result: Rec): number => {
  if (job.json) emitJson(job.ctx, "drafts" in result ? result["drafts"] : result);
  else if (job.name === "list") listText(job.ctx, listOf(result["drafts"]));
  else if (result["message"]) job.ctx.out(`${String(result["message"])}\n`);
  else job.ctx.out(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
};

const urlEncode = (params: ReadonlyArray<readonly [string, string]>): string =>
  params
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value).replace(/%20/gu, "+")}`,
    )
    .join("&");

// --- check ---------------------------------------------------------------------------------------

const issueText = (issue: Rec): string => {
  const location = issue["line"] ? `line ${String(issue["line"])}:${String(issue["column"])}` : "";
  const where = [strOf(issue["path"]), location]
    .filter((part) => part !== undefined && part !== "")
    .join(" ");
  const count =
    typeof issue["count"] === "number" && issue["count"] > 1 ? ` (${issue["count"]} places)` : "";
  const fix = issue["fix"] ? ` Fix: ${String(issue["fix"])}` : "";
  return `${where === "" ? "" : `${where}: `}${String(issue["message"])}${count}${fix}`;
};

const printCheck = (ctx: Ctx, report: Rec): void => {
  const out = (text: string): void => ctx.out(`${text}\n`);
  out(`pressbed ${strOf(report["cliVersion"]) ?? CLI_VERSION} -> ${strOf(report["apiUrl"]) ?? ""}`);
  if (report["offline"]) {
    out(`Offline: ${strOf(report["networkError"]) ?? "server unreachable"}`);
    out("Checked markup locally. Account and server limits were not checked.");
  } else if (isRec(report["limits"])) {
    const account = recOf(report["account"]);
    out(
      `Account: ${strOf(account["name"]) ?? "unknown"} (key: ${strOf(account["apiKeyName"]) ?? "unknown"})`,
    );
    const limits = report["limits"];
    out(
      `Limit: ${formatBytes(Number(limits["maxBytes"]))} per upload, ${String(limits["maxPages"])} page(s)`,
    );
    out(`Custom URLs: ${recOf(report["capabilities"])["customUrls"] ? "enabled" : "not enabled"}`);
  }
  if (isRec(report["slug"])) {
    const slug = report["slug"];
    const message = slug["message"] ? `. ${String(slug["message"])}` : "";
    out(`Custom URL "${String(slug["slug"])}": ${String(slug["status"])}${message}`);
  }
  if (report["path"] && Array.isArray(report["pages"]))
    out(
      `\n${String(report["path"])} (${plural(report["pages"].length, "page")}, ${formatBytes(Number(report["totalBytes"] ?? 0))})`,
    );
  const issues = listOf(report["issues"]).filter(isRec);
  for (const issue of issues)
    out(`${issue["level"] === "error" ? "Error" : "Warning"}: ${issueText(issue)}`);
  if (issues.length === 0)
    for (const entry of listOf(report["errors"])) out(`Error: ${String(entry)}`);
  out(report["ok"] ? "\nReady." : "\nNot ready.");
};

const hasExt = (path: string, ...exts: string[]): boolean =>
  exts.some((ext) => path.toLowerCase().endsWith(ext));

/** What `check` sends, the path it shows and the pages it can check offline. */
interface CheckInput {
  readonly payload: Record<string, unknown>;
  readonly path?: string;
  readonly pages?: ReadonlyArray<Page>;
}

const checkInput = (ctx: Ctx, parsed: Parsed): Effect.Effect<CheckInput, Failure> =>
  Effect.gen(function* () {
    const filesJson = one(parsed, "files-json");
    const fileArg = parsed.pos[0];
    if (filesJson !== undefined && filesJson !== "") {
      const path = resolveReal(ctx, filesJson);
      const loaded = yield* loadFilesJson(path).pipe(Effect.mapError(generic));
      const pages = loaded.files.map((entry) => ({
        path: String(entry["path"]),
        html: String(entry["html"]),
      }));
      return { payload: { files: loaded.files }, path, pages };
    }
    if (fileArg === undefined || fileArg === "") return { payload: {} };
    const path = resolveReal(ctx, fileArg);
    if (!existsSync(path)) return yield* configFailure(`Path does not exist: ${path}`);
    if (isDirectory(path)) {
      const pages = yield* attempt(() => readHtmlFolder(path), generic);
      if (pages.length === 0) return yield* configFailure(`No .html files found in ${path}`);
      return { payload: { files: pages }, path, pages };
    }
    if (hasExt(path, ".html", ".htm")) {
      const html = yield* attempt(() => readUtf8(path), generic);
      return { payload: { html }, path, pages: [{ path: "index.html", html }] };
    }
    if (!hasExt(path, ".md", ".txt"))
      return yield* configFailure(
        "Unsupported file type; use .md, .txt, .html, .htm, or a folder.",
      );
    const content = yield* attempt(() => readUtf8(path), generic);
    const filename = path.split(sep).pop() ?? path;
    const format = hasExt(path, ".txt") ? "text" : "markdown";
    const rendered = yield* render(content, { format, filename }).pipe(
      Effect.mapError((problem) => configFailure(problem.message)),
    );
    return {
      payload: { content, filename, format },
      path,
      pages: [{ path: "index.html", html: rendered.doc }],
    };
  });

/** The report when the server is out of reach: local markup checks and the slug rules only. */
const offlineReport = (
  base: string,
  reason: string,
  pages: ReadonlyArray<Page> | undefined,
  slug: string | undefined,
): Rec => {
  const local = pages === undefined ? undefined : validateUpload(pages, { pagePathProblem });
  const why = slug === undefined ? undefined : slugProblem(slug);
  return {
    ok: false,
    offline: true,
    networkError: `Could not reach ${base}: ${reason}`,
    ...(local === undefined
      ? {}
      : {
          markupOk: local.ok,
          totalBytes: local.totalBytes,
          pages: local.pages.map(({ path, bytes, title, hasScripts }) => ({
            path,
            bytes,
            title,
            hasScripts,
          })),
          issues: local.issues,
          errors: local.errors,
          warnings: local.warnings,
        }),
    ...(slug === undefined
      ? {}
      : {
          slug:
            why === undefined
              ? { slug, status: "unchecked", message: "Availability was not checked offline." }
              : { slug, status: "unavailable", message: why },
        }),
  };
};

const checkCommand: Handler = (job) =>
  Effect.gen(function* () {
    const input = yield* checkInput(job.ctx, job.parsed);
    const slug = one(job.parsed, "slug")?.trim().toLowerCase();
    const payload = { ...input.payload, ...(slug === undefined ? {} : { slug }) };
    const fresh = yield* job
      .request({ path: "/api/check", method: "POST", payload, optionalAuth: true })
      .pipe(
        Effect.catchTag("NetError", (problem) =>
          Effect.succeed(offlineReport(job.base, problem.message, input.pages, slug)),
        ),
      );
    const report: Rec = {
      cliVersion: CLI_VERSION,
      apiUrl: job.base,
      ...(input.path === undefined ? {} : { path: input.path }),
      ...fresh,
    };
    if (job.json) emitJson(job.ctx, report);
    else printCheck(job.ctx, report);
    return report["ok"] ? 0 : 1;
  });

// --- download ------------------------------------------------------------------------------------

const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Write a new private file. A failed write leaves no file behind. */
const writeNew = (dest: string, content: string): Effect.Effect<void, Failure> =>
  Effect.acquireUseRelease(
    attempt(() => openSync(dest, NEW_FILE, 0o600), generic),
    (fd) =>
      attempt(() => void writeSync(fd, content), generic).pipe(
        Effect.tapError(() =>
          Effect.sync(() => void tryOption(() => rmSync(dest, { force: true }))),
        ),
      ),
    (fd) => Effect.sync(() => void tryOption(() => closeSync(fd))),
  );

/** The path, or the first unused `<name>-2<ext>` variant. */
const uniquePath = (target: string): string => {
  const { dir, name, ext } = parse(target);
  let candidate = target;
  for (let number = 2; taken(candidate); number += 1)
    candidate = join(dir, `${name}-${number}${ext}`);
  return candidate;
};

/** The pages of a source answer. Paths are unique and no page is also a folder. */
const sourcePages = (rawPages: unknown): Page[] | string => {
  if (!Array.isArray(rawPages) || rawPages.length === 0)
    return "Server returned no pages to download.";
  const pages: Page[] = [];
  const seenLower = new Set<string>();
  const dirPrefixes = new Set<string>();
  for (const page of rawPages) {
    if (!isRec(page) || pagePathProblem(page["path"]) !== undefined || !isStr(page["html"]))
      return "Server returned an invalid page entry.";
    const path = String(page["path"]);
    const lowered = path.toLowerCase();
    if (seenLower.has(lowered)) return "Server returned duplicate page paths.";
    seenLower.add(lowered);
    const segments = lowered.split("/");
    for (let index = 1; index < segments.length; index += 1)
      dirPrefixes.add(segments.slice(0, index).join("/"));
    pages.push({ path, html: page["html"] });
  }
  if ([...seenLower].some((path) => dirPrefixes.has(path)))
    return "Server returned conflicting page and folder paths.";
  return pages;
};

/** Write one page as a file, or many pages into a new folder that a failure removes. */
const writePages = (target: string, pages: ReadonlyArray<Page>): Effect.Effect<void, Failure> => {
  const [only] = pages;
  if (pages.length === 1 && only !== undefined) return writeNew(target, only.html);
  return attempt(() => mkdirSync(target, { recursive: false }), generic).pipe(
    Effect.andThen(
      Effect.forEach(
        pages,
        (page) => {
          // Page paths passed pagePathProblem, so none can leave the folder.
          const dest = resolve(target, page.path);
          return attempt(() => mkdirSync(join(dest, ".."), { recursive: true }), generic).pipe(
            Effect.andThen(writeNew(dest, page.html)),
          );
        },
        { discard: true },
      ).pipe(
        Effect.tapError(() =>
          Effect.sync(() => void tryOption(() => rmSync(target, { recursive: true, force: true }))),
        ),
      ),
    ),
  );
};

interface Receipt {
  readonly ok: true;
  readonly draftId: string;
  readonly slug: string | null;
  readonly title: unknown;
  readonly versionNumber: number;
  readonly owned: boolean;
  readonly path: string;
  readonly pages: ReadonlyArray<string>;
  readonly uploadCommand: string;
}

const writeDownloaded = (
  ctx: Ctx,
  source: Rec,
  base: string,
  extraArgs: ReadonlyArray<string>,
): Effect.Effect<Receipt, Failure> =>
  Effect.gen(function* () {
    const draftId = source["draftId"];
    if (!isStr(draftId) || !DRAFT_ID_RE.test(draftId))
      return yield* configFailure("Server returned an invalid draft ID.");
    const slugRaw = source["slug"];
    if (
      slugRaw !== undefined &&
      slugRaw !== null &&
      (!isStr(slugRaw) || slugProblem(slugRaw) !== undefined)
    )
      return yield* configFailure("Server returned an invalid slug.");
    const slug = isStr(slugRaw) ? slugRaw : undefined;
    const version = source["versionNumber"];
    if (!isVersion(version, 999_999_999))
      return yield* configFailure("Server returned an invalid version number.");
    const pages = sourcePages(source["pages"]);
    if (isStr(pages)) return yield* configFailure(pages);
    const baseDir = resolve(ctx.cwd);
    const name = slug ?? draftId;
    const target = uniquePath(
      join(baseDir, pages.length === 1 ? `${name}-v${version}.html` : `${name}-v${version}`),
    );
    yield* writePages(target, pages);
    const owned = Boolean(source["owned"]);
    if (owned)
      yield* saveBinding(
        ctx,
        base,
        target,
        {
          draftId,
          slug,
          publicUrl: `${rstripSlash(base)}/d/${name}`,
          versionNumber: version,
        },
        target,
      );
    const parts = ["tailplan", "upload", relative(baseDir, target), ...extraArgs].map(shellQuote);
    return {
      ok: true,
      draftId,
      slug: slug ?? null,
      title: source["title"] ?? null,
      versionNumber: version,
      owned,
      path: target,
      pages: pages.map((page) => page.path),
      uploadCommand: [...parts, ...(owned ? [] : ["--new"])].join(" "),
    };
  });

const downloadCommand: Handler = (job) =>
  Effect.gen(function* () {
    const { ctx, parsed, base } = job;
    const draft = yield* draftRef(job);
    const source = yield* job.request({ path: `/api/drafts/${draft}/source`, optionalAuth: true });
    if (flag(parsed, "print-source")) {
      emitJson(ctx, source);
      return 0;
    }
    const extra = [
      ...((one(parsed, "base-url") ?? "") === "" ? [] : ["--base-url", base]),
      ...(flag(parsed, "allow-insecure-http") ? ["--allow-insecure-http"] : []),
    ];
    const receipt = yield* writeDownloaded(ctx, source, base, extra);
    if (job.json) emitJson(ctx, receipt);
    else
      ctx.out(
        `Downloaded ${receipt.path} (${plural(receipt.pages.length, "page")}, v${receipt.versionNumber})\nUpload: ${receipt.uploadCommand}\n`,
      );
    return 0;
  });

// --- The other commands --------------------------------------------------------------------------

const shareCommand: Handler = (job) =>
  Effect.gen(function* () {
    const { ctx, parsed } = job;
    const draft = yield* draftRef(job);
    const path = `/api/drafts/${draft}/sharing`;
    const visibility = one(parsed, "visibility");
    const workspace = one(parsed, "workspace");
    const changes = {
      ...(visibility === undefined ? {} : { visibility }),
      ...(workspace === undefined ? {} : { workspace }),
    };
    let result: Rec | undefined =
      Object.keys(changes).length > 0 ? yield* call(job, path, "POST", changes) : undefined;
    const role = one(parsed, "role") ?? "viewer";
    for (const grant of grantsOf(parsed, "grant"))
      result = yield* call(job, `${path}/grants`, "POST", { ...grant, role });
    for (const grant of grantsOf(parsed, "revoke"))
      result = yield* call(job, `${path}/grants`, "DELETE", grant);
    const shown = result ?? (yield* call(job, path));
    if (job.json) {
      emitJson(ctx, shown);
      return 0;
    }
    ctx.out(
      `${draft}: ${String(shown["visibility"])} in workspace ${String(shown["workspace"])}\n`,
    );
    ctx.out(`  ${String(shown["shareUrl"])}\n`);
    for (const grant of listOf(shown["grants"]).map(recOf))
      ctx.out(`  ${String(grant["role"])}: ${String(grant["type"])} ${String(grant["value"])}\n`);
    return 0;
  });

const readKeyLine = (ctx: Ctx): Effect.Effect<string, Failure> =>
  Effect.tryPromise({ try: () => ctx.readSecretLine("API key: "), catch: generic });

const authCommand: Handler = (job) =>
  Effect.gen(function* () {
    const { ctx, parsed, action, base } = job;
    if (action === "logout") {
      const tokenFile = yield* envVar(ctx, "TOKEN_FILE");
      if (tokenFile !== "" || Object.keys(readCredentials(ctx).origins).length === 0)
        rmSync(tokenFile === "" ? join(stateDir(ctx), "token") : tokenFile, { force: true });
      yield* removeCredentials(ctx, base);
      return done(job, { ok: true, message: "Local credentials removed." });
    }
    let key = parsed.pos[0];
    if (action === "login" && flag(parsed, "device"))
      key = yield* deviceLogin(
        ctx,
        (path, method, payload) =>
          job
            .request({ path, method, payload, token: "" })
            .pipe(Effect.catchTag("NetError", () => Effect.fail(generic()))),
        one(parsed, "client-name") || defaultClientName(),
        () => configFailure("The server sent a key in an unexpected form."),
      );
    if (key === undefined || key === "") {
      if (action === "login")
        ctx.err(
          `Or run: pressbed auth login --device --base-url ${base}\nOpen ${base}/cli/auth\nGenerate a key, then paste it here.\n`,
        );
      key = yield* readKeyLine(ctx);
    }
    if (key === "") return yield* configFailure("No key entered. Nothing saved.");
    const identity = yield* call(job, "/api/me", "GET", undefined, key);
    yield* saveCredentials(ctx, base, key, {
      keyId: strOf(identity["apiKeyId"]),
      accountName: strOf(identity["accountName"]),
      defaultWorkspace: strOf(identity["defaultWorkspace"]),
    });
    return done(job, {
      ok: true,
      message: `Logged in as ${String(identity["accountName"])}.`,
      ...identity,
    });
  });

const keysCommand: Handler = (job) =>
  Effect.gen(function* () {
    const arg = job.parsed.pos[0] ?? "";
    if (job.action === "list") return done(job, yield* call(job, "/api/api-keys"));
    if (job.action === "create")
      return done(
        job,
        yield* call(job, "/api/api-keys", "POST", {
          name: arg,
          scope: one(job.parsed, "scope") ?? "rw",
        }),
      );
    if (!DRAFT_ID_RE.test(arg)) return yield* configFailure("API key ID is invalid.");
    return done(job, yield* call(job, `/api/api-keys/${arg}/revoke`, "POST", {}));
  });

/** The page size `pressbed list` asks for: the most the API gives in one answer. */
const LIST_PAGE_SIZE = 500;

/** Every page of a listing: follows `hasMore` and merges the drafts, once each by `draftId`. */
export const listAllPages = <E, R>(
  fetchPage: (offset: number) => Effect.Effect<Rec, E, R>,
): Effect.Effect<Rec, E, R> =>
  Effect.gen(function* () {
    const merged = new Map<string, unknown>();
    for (let offset = 0; ;) {
      const page = yield* fetchPage(offset);
      const drafts = listOf(page["drafts"]);
      for (const item of drafts) {
        merged.set(strOf(recOf(item)["draftId"]) ?? `row-${merged.size}`, item);
      }
      offset += drafts.length;
      if (page["hasMore"] !== true || drafts.length === 0) {
        return { ...page, drafts: [...merged.values()], offset: 0, hasMore: false };
      }
    }
  });

const listCommand: Handler = (job) =>
  Effect.gen(function* () {
    const { parsed } = job;
    const params = (["view", "q", "sort", "dir", "repo"] as const)
      .map((key): [string, string] => [key, one(parsed, key) ?? ""])
      .filter(([, value]) => value !== "");
    const word = one(parsed, "tag");
    if (word !== undefined) {
      const tag = word.trim().toLowerCase();
      if (!TAG_RE.test(tag)) return yield* configFailure(badTag(word));
      params.push(["tag", tag]);
    }
    if (flag(parsed, "archived")) params.push(["archived", "1"]);
    const explicit = (["limit", "offset", "page"] as const)
      .map((key): [string, string] => [key, one(parsed, key) ?? ""])
      .filter(([, value]) => value !== "");
    const page = (extra: ReadonlyArray<[string, string]>) => {
      const all = [...params, ...extra];
      return call(job, `/api/drafts${all.length > 0 ? `?${urlEncode(all)}` : ""}`);
    };
    const first = yield* page(explicit);
    // An explicit window is one page. Otherwise a list that says `hasMore` is read to its end, so
    // no draft is dropped silently.
    if (explicit.length > 0 || first["hasMore"] !== true) return done(job, first);
    return done(
      job,
      yield* listAllPages((offset) =>
        page([
          ["limit", String(LIST_PAGE_SIZE)],
          ["offset", String(offset)],
        ]),
      ),
    );
  });

const tagCommand: Handler = (job) =>
  Effect.gen(function* () {
    const { parsed } = job;
    const draft = yield* draftRef(job);
    const toArray = (values: ReadonlyArray<string>) => {
      const tags = parseTags(values);
      return isStr(tags) ? Effect.fail(configFailure(tags)) : Effect.succeed(tags);
    };
    const changes: Record<string, unknown> = {};
    const setTags = one(parsed, "set");
    if (setTags !== undefined) changes["tags"] = yield* toArray([setTags]);
    if (many(parsed, "add").length > 0) changes["addTags"] = yield* toArray(many(parsed, "add"));
    if (many(parsed, "remove").length > 0)
      changes["removeTags"] = yield* toArray(many(parsed, "remove"));
    if (Object.keys(changes).length === 0)
      return yield* configFailure("Give +tag, -tag, or --set a,b to change tags.");
    const result = yield* call(job, `/api/drafts/${draft}`, "PATCH", changes);
    const tags = listOf(recOf(result["draft"])["tags"]);
    return done(job, {
      ...result,
      message: `Tags for ${draft}: ${tags.length > 0 ? tags.map(String).join(", ") : "none"}`,
    });
  });

/** A draft command that is one request: its path after the draft, method, body and message. */
interface DraftAction {
  readonly path: string;
  readonly method: string;
  readonly payload?: Rec;
  readonly message?: string;
}

const DRAFT_ACTIONS: Readonly<
  Record<string, (draft: string, reason: string | null) => DraftAction>
> = {
  history: () => ({ path: "", method: "GET" }),
  delete: () => ({ path: "", method: "DELETE" }),
  trash: (draft) => ({
    path: "/trash",
    method: "POST",
    payload: {},
    message: `Moved ${draft} to the trash. Restore it with: pressbed restore ${draft}`,
  }),
  restore: (draft) => ({
    path: "/restore",
    method: "POST",
    payload: {},
    message: `Restored ${draft} from the trash.`,
  }),
  purge: (draft) => ({
    path: "/purge",
    method: "DELETE",
    message: `Deleted ${draft} for good. Its stored bytes go at the next sweep.`,
  }),
  enable: (_draft, reason) => ({ path: "/enable", method: "POST", payload: { reason } }),
  disable: (_draft, reason) => ({ path: "/disable", method: "POST", payload: { reason } }),
  archive: (draft) => ({
    path: "",
    method: "PATCH",
    payload: { archived: true },
    message: `Archived ${draft}. It leaves the dashboard. Its links still work.`,
  }),
  unarchive: (draft) => ({
    path: "",
    method: "PATCH",
    payload: { archived: false },
    message: `Restored ${draft} to the dashboard.`,
  }),
  favorite: (draft) => ({
    path: "/favorite",
    method: "POST",
    payload: { favorite: true },
    message: `Added ${draft} to favorites.`,
  }),
  unfavorite: (draft) => ({
    path: "/favorite",
    method: "POST",
    payload: { favorite: false },
    message: `Removed ${draft} from favorites.`,
  }),
};

const draftCommand: Handler = (job) =>
  Effect.gen(function* () {
    const draft = yield* draftRef(job);
    const step = DRAFT_ACTIONS[job.name]?.(draft, one(job.parsed, "reason") ?? null);
    if (step === undefined) return yield* configFailure("unknown command");
    const result = yield* call(job, `/api/drafts/${draft}${step.path}`, step.method, step.payload);
    return done(job, step.message === undefined ? result : { ...result, message: step.message });
  });

const simple =
  (path: string): Handler =>
  (job) =>
    call(job, path).pipe(Effect.map((result) => done(job, result)));

const HANDLERS: Readonly<Record<string, Handler>> = {
  check: checkCommand,
  download: downloadCommand,
  share: shareCommand,
  auth: authCommand,
  keys: keysCommand,
  list: listCommand,
  tag: tagCommand,
  whoami: simple("/api/me"),
  themes: simple("/api/themes"),
  typography: simple("/api/typography"),
};

/** Run one management command. The result is the exit code. */
export const managementMain = (ctx: Ctx, rawArgv: ReadonlyArray<string>): Effect.Effect<number> => {
  const argv = rewriteTagTokens(rawArgv);
  const name = argv[0] ?? "";
  const choices = ACTIONS[name];
  const action = choices === undefined ? undefined : argv[1];
  const usage = (message: string): Effect.Effect<number> => {
    ctx.err(`${HELP}pressbed ${name}: error: ${message}\n`);
    return Effect.succeed(EXIT_USAGE);
  };
  const help = (): Effect.Effect<number> => {
    ctx.out(HELP);
    return Effect.succeed(0);
  };
  if (choices !== undefined && (action === undefined || action.startsWith("-")))
    return action === "-h" || action === "--help"
      ? help()
      : usage("the following arguments are required: action");
  if (choices !== undefined && action !== undefined && !choices.includes(action))
    return usage(
      `argument action: invalid choice: '${action}' (choose from ${choices.map((item) => `'${item}'`).join(", ")})`,
    );
  const argSpec = SPECS[action === undefined ? name : `${name} ${action}`];
  if (argSpec === undefined) return usage("unknown command");
  const parsed = parseArgv(argv.slice(action === undefined ? 1 : 2), argSpec);
  if (!isParsed(parsed)) return usage(parsed);
  if (flag(parsed, "help")) return help();
  const json = flag(parsed, "json");
  return Effect.gen(function* () {
    const flagged = one(parsed, "base-url");
    const base = yield* baseUrlFor(
      ctx,
      flagged === "" ? undefined : flagged,
      flag(parsed, "allow-insecure-http"),
    );
    const job: Job = { ctx, name, action, parsed, base, json, request: makeRequest(ctx, base) };
    return yield* (HANDLERS[name] ?? draftCommand)(job);
  }).pipe(
    Effect.catchTag("NetError", () => Effect.fail(generic())),
    Effect.mapError((problem) => failure("management", problem.message)),
    Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))),
  );
};
