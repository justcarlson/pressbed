/* oxlint-disable executor/no-try-catch-or-throw -- node fs boundary: close and clean up on a failed write */
/**
 * The management commands: auth, whoami, list, history, keys, disable, enable, delete, themes,
 * typography, check, favorite, unfavorite, download, share, tag, archive and unarchive.
 * The Python client is the reference for every message and every request.
 */
import { validateUpload } from "@pressbed/core/html-validator";
import { render } from "@pressbed/themes/render";
import { Duration, Effect, Option } from "effect";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { isParsed, many, one, flag, parseArgv } from "./args.ts";
import type { ArgSpec, OptSpec, Parsed } from "./args.ts";
import {
  CLI_VERSION,
  DRAFT_ID_RE,
  EXIT_USAGE,
  NetError,
  attempt,
  configFailure,
  envVar,
  failure,
  formatBytes,
  isRec,
  isStr,
  listOf,
  pagePathProblem,
  parseDraftRef,
  parseJson,
  parseTags,
  recOf,
  shellQuote,
  singleTag,
  slugProblem,
  strOf,
  validateBaseUrl,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { bodyText, send } from "./http.ts";
import {
  defaultBaseUrl,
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
  emitFailure,
  errorDetail,
  isDirectory,
  loadFilesJson,
  readHtmlFolder,
  readUtf8,
  resolveReal,
} from "./upload.ts";
import type { Page } from "./upload.ts";

export const MANAGEMENT_COMMANDS: ReadonlySet<string> = new Set([
  "auth",
  "whoami",
  "list",
  "history",
  "keys",
  "disable",
  "enable",
  "delete",
  "themes",
  "typography",
  "check",
  "favorite",
  "unfavorite",
  "download",
  "share",
  "tag",
  "archive",
  "unarchive",
]);

const GENERIC = "Request failed. Check credentials, configuration, and connectivity.";
const LIST_VIEWS = ["active", "favorites", "living", "shared", "archived", "all"];
const LIST_SORTS = ["updated", "living", "favorited", "created", "title", "relevance"];

const generic = (): Failure => failure("management", GENERIC);

// --- Argument specs ------------------------------------------------------------------------------

const opt = (
  kind: OptSpec["kind"],
  names: ReadonlyArray<string>,
  choices?: ReadonlyArray<string>,
) => (choices === undefined ? { names, kind } : { names, kind, choices });

const COMMON: ReadonlyArray<OptSpec> = [
  opt("one", ["--base-url", "--api-url"]),
  opt("flag", ["--json"]),
  opt("flag", ["--allow-insecure-http"]),
];

const DRAFT: ArgSpec["positionals"] = [{ name: "draft" }];

const specFor = (command: string, action: string | undefined): ArgSpec | undefined => {
  const withCommon = (
    extra: ReadonlyArray<OptSpec>,
    positionals?: ArgSpec["positionals"],
  ): ArgSpec =>
    positionals === undefined
      ? { opts: [...COMMON, ...extra] }
      : { opts: [...COMMON, ...extra], positionals };
  const plain = withCommon([]);
  const draftOnly = withCommon([], DRAFT);
  const table: Readonly<Record<string, ArgSpec | undefined>> = {
    whoami: plain,
    themes: plain,
    typography: plain,
    list: withCommon([
      opt("one", ["--tag"]),
      opt("one", ["--view"], LIST_VIEWS),
      opt("one", ["--q"]),
      opt("one", ["--sort"], LIST_SORTS),
      opt("one", ["--dir"], ["asc", "desc"]),
      opt("one", ["--repo"]),
      opt("flag", ["--archived"]),
    ]),
    tag: withCommon(
      [opt("many", ["--add"]), opt("many", ["--remove"]), opt("one", ["--set"])],
      DRAFT,
    ),
    check: withCommon(
      [opt("one", ["--slug"]), opt("one", ["--files-json"])],
      [{ name: "file", optional: true }],
    ),
    disable: withCommon([opt("one", ["--reason"])], DRAFT),
    history: draftOnly,
    enable: draftOnly,
    delete: draftOnly,
    favorite: draftOnly,
    unfavorite: draftOnly,
    archive: draftOnly,
    unarchive: draftOnly,
    download: withCommon([opt("flag", ["--print-source"])], DRAFT),
    share: withCommon(
      [
        opt("one", ["--visibility"], VISIBILITIES),
        opt("one", ["--workspace"]),
        opt("many", ["--grant-email"]),
        opt("many", ["--grant-tailscale"]),
        opt("many", ["--grant-group"]),
        opt("one", ["--role"], GRANT_ROLES),
        opt("many", ["--revoke-email"]),
        opt("many", ["--revoke-tailscale"]),
        opt("many", ["--revoke-group"]),
      ],
      DRAFT,
    ),
  };
  const nested: Readonly<Record<string, Readonly<Record<string, ArgSpec>>>> = {
    auth: {
      login: withCommon([opt("flag", ["--device"]), opt("one", ["--client-name"])]),
      set: withCommon([], [{ name: "key", optional: true }]),
      logout: plain,
    },
    keys: {
      list: plain,
      create: withCommon([], [{ name: "name" }]),
      revoke: withCommon([], [{ name: "key_id" }]),
    },
  };
  const group = nested[command];
  return group === undefined ? table[command] : action === undefined ? undefined : group[action];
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

interface Req {
  readonly path: string;
  readonly method?: string;
  readonly payload?: unknown;
  /** An empty string means no credential. */
  readonly token?: string;
  readonly optionalAuth?: boolean;
}

export type Request = (req: Req) => Effect.Effect<Rec, Failure | NetError>;

const makeRequest =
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
      const reply = yield* send({
        url: base + req.path,
        method: req.method ?? "GET",
        headers: {
          "Content-Type": "application/json",
          ...(credential === "" ? {} : { Authorization: `Bearer ${credential}` }),
        },
        ...(req.payload === undefined ? {} : { body: JSON.stringify(req.payload) }),
      });
      const text = bodyText(reply);
      if (reply.status >= 300)
        return yield* configFailure(errorDetail(reply.status, text, credential).detail);
      const data = Option.getOrUndefined(parseJson(text));
      if (data === undefined) return yield* generic();
      if (!isRec(data)) return yield* configFailure("Server returned an invalid response.");
      return data;
    });

const readCredential = (
  ctx: Ctx,
  base: string,
  optional: boolean,
): Effect.Effect<string, Failure> =>
  lookupApiKey(ctx, base).pipe(
    Effect.catchIf(
      (problem) => optional && problem.code === "missing_token",
      () => Effect.succeed(""),
    ),
  );

// --- Device login --------------------------------------------------------------------------------

export const defaultClientName = (): string =>
  `pressbed CLI on ${hostname().slice(0, 60) || "this computer"}`;

/** An API key is one printable token. */
export const keyIsSafe = (key: unknown): key is string =>
  // oxlint-disable-next-line no-control-regex -- reject control characters in a key
  isStr(key) && key !== "" && !/\s/u.test(key) && !/[\u0000-\u001f]/u.test(key);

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

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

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
    for (const error of listOf(report["errors"]))
      // oxlint-disable-next-line executor/no-unknown-error-message -- a report entry is data, not a thrown value
      out(`Error: ${String(error)}`);
  out(report["ok"] ? "\nReady." : "\nNot ready.");
};

/** Check a page set locally with the same rules as the server. */
const validateOffline = (pages: ReadonlyArray<Page>): Rec => {
  const result = validateUpload(pages, { pagePathProblem });
  return {
    ok: result.ok,
    totalBytes: result.totalBytes,
    pages: result.pages.map((page) => ({
      path: page.path,
      bytes: page.bytes,
      title: page.title,
      hasScripts: page.hasScripts,
    })),
    issues: result.issues,
    errors: result.errors,
    warnings: result.warnings,
  };
};

const hasExt = (path: string, ...exts: string[]): boolean =>
  exts.some((ext) => path.toLowerCase().endsWith(ext));

const checkCommand = (
  ctx: Ctx,
  base: string,
  parsed: Parsed,
  request: Request,
): Effect.Effect<number, Failure | NetError> =>
  Effect.gen(function* () {
    const payload: Record<string, unknown> = {};
    let offlinePages: ReadonlyArray<Page> | undefined;
    let displayPath: string | undefined;
    const filesJson = one(parsed, "files-json");
    const fileArg = parsed.pos[0];
    if (filesJson !== undefined && filesJson !== "") {
      const source = resolveReal(ctx, filesJson);
      const loaded = yield* loadFilesJson(source).pipe(Effect.mapError(generic));
      const pages = loaded.files.map((entry) => ({
        path: String(entry["path"]),
        html: String(entry["html"]),
      }));
      offlinePages = pages;
      payload["files"] = loaded.files;
      displayPath = source;
    } else if (fileArg !== undefined && fileArg !== "") {
      const source = resolveReal(ctx, fileArg);
      displayPath = source;
      if (!existsSync(source)) return yield* configFailure(`Path does not exist: ${source}`);
      if (isDirectory(source)) {
        const pages = yield* attempt(() => readHtmlFolder(source), generic);
        if (pages.length === 0) return yield* configFailure(`No .html files found in ${source}`);
        offlinePages = pages;
        payload["files"] = pages;
      } else if (hasExt(source, ".html", ".htm")) {
        const doc = yield* attempt(() => readUtf8(source), generic);
        payload["html"] = doc;
        offlinePages = [{ path: "index.html", html: doc }];
      } else if (hasExt(source, ".md", ".txt")) {
        const text = yield* attempt(() => readUtf8(source), generic);
        const name = source.split(sep).pop() ?? source;
        const format = hasExt(source, ".txt") ? "text" : "markdown";
        payload["content"] = text;
        payload["filename"] = name;
        payload["format"] = format;
        const rendered = yield* render(text, { format, filename: name }).pipe(
          Effect.mapError((problem) => configFailure(problem.message)),
        );
        offlinePages = [{ path: "index.html", html: rendered.doc }];
      } else
        return yield* configFailure(
          "Unsupported file type; use .md, .txt, .html, .htm, or a folder.",
        );
    }
    const slugArg = one(parsed, "slug");
    if (slugArg !== undefined) payload["slug"] = slugArg.trim().toLowerCase();
    const token = yield* readCredential(ctx, base, true);
    const fresh = yield* request({
      path: "/api/check",
      method: "POST",
      payload,
      token,
      optionalAuth: true,
    }).pipe(
      Effect.map((report): Rec => report),
      Effect.catchTag("NetError", (problem) =>
        Effect.sync((): Rec => {
          let report: Record<string, unknown> = {
            ok: false,
            offline: true,
            networkError: `Could not reach ${base}: ${problem.message}`,
          };
          if (offlinePages !== undefined) {
            const local = validateOffline(offlinePages);
            report = {
              ...report,
              markupOk: local["ok"],
              totalBytes: local["totalBytes"],
              pages: local["pages"],
              issues: local["issues"],
              errors: local["errors"],
              warnings: local["warnings"],
            };
          }
          if (slugArg !== undefined) {
            const wanted = slugArg.trim().toLowerCase();
            const why = slugProblem(wanted);
            report["slug"] =
              why === undefined
                ? {
                    slug: wanted,
                    status: "unchecked",
                    message: "Availability was not checked offline.",
                  }
                : { slug: wanted, status: "unavailable", message: why };
          }
          return report;
        }),
      ),
    );
    const report: Rec = {
      cliVersion: CLI_VERSION,
      apiUrl: base,
      ...(displayPath === undefined ? {} : { path: displayPath }),
      ...fresh,
    };
    if (flag(parsed, "json")) ctx.out(`${JSON.stringify(report)}\n`);
    else printCheck(ctx, report);
    return report["ok"] ? 0 : 1;
  });

// --- download ------------------------------------------------------------------------------------

const writeNew = (dest: string, content: string): void => {
  const fd = openSync(
    dest,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, content);
  } catch (error) {
    closeSync(fd);
    rmSync(dest, { force: true });
    throw error;
  }
  closeSync(fd);
};

const taken = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** The path, or the first unused `<name>-2<ext>` variant. */
const uniquePath = (target: string): string => {
  if (!taken(target)) return target;
  const slash = target.lastIndexOf("/");
  const name = target.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let number = 2; ; number += 1) {
    const candidate = `${target.slice(0, slash + 1)}${stem}-${number}${ext}`;
    if (!taken(candidate)) return candidate;
  }
};

const writeDownloaded = (
  ctx: Ctx,
  source: Rec,
  base: string,
  extraArgs: ReadonlyArray<string>,
): Effect.Effect<Rec, Failure> =>
  Effect.gen(function* () {
    const bad = (message: string) => configFailure(message);
    const draftId = source["draftId"];
    if (!isStr(draftId) || !DRAFT_ID_RE.test(draftId))
      return yield* bad("Server returned an invalid draft ID.");
    const slugRaw = source["slug"];
    if (
      slugRaw !== undefined &&
      slugRaw !== null &&
      (!isStr(slugRaw) || slugProblem(slugRaw) !== undefined)
    )
      return yield* bad("Server returned an invalid slug.");
    const slug = isStr(slugRaw) ? slugRaw : undefined;
    const version = source["versionNumber"];
    if (
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > 999_999_999
    )
      return yield* bad("Server returned an invalid version number.");
    const rawPages = source["pages"];
    if (!Array.isArray(rawPages) || rawPages.length === 0)
      return yield* bad("Server returned no pages to download.");
    const pages: Page[] = [];
    const seenLower = new Set<string>();
    const dirPrefixes = new Set<string>();
    for (const page of rawPages) {
      if (!isRec(page) || pagePathProblem(page["path"]) !== undefined || !isStr(page["html"]))
        return yield* bad("Server returned an invalid page entry.");
      const path = String(page["path"]);
      const lowered = path.toLowerCase();
      if (seenLower.has(lowered)) return yield* bad("Server returned duplicate page paths.");
      seenLower.add(lowered);
      const segments = lowered.split("/");
      for (let index = 1; index < segments.length; index += 1)
        dirPrefixes.add(segments.slice(0, index).join("/"));
      pages.push({ path, html: page["html"] });
    }
    if ([...seenLower].some((path) => dirPrefixes.has(path)))
      return yield* bad("Server returned conflicting page and folder paths.");
    const baseDir = resolve(ctx.cwd);
    const name = slug ?? draftId;
    const only = pages.length === 1 ? pages[0] : undefined;
    const target = uniquePath(
      join(baseDir, only === undefined ? `${name}-v${version}` : `${name}-v${version}.html`),
    );
    yield* attempt(() => {
      if (only !== undefined) {
        writeNew(target, only.html);
        return;
      }
      mkdirSync(target, { recursive: false });
      try {
        // Page paths passed pagePathProblem, so none can leave the folder.
        for (const page of pages) {
          const dest = resolve(target, page.path);
          mkdirSync(join(dest, ".."), { recursive: true });
          writeNew(dest, page.html);
        }
      } catch (error) {
        rmSync(target, { recursive: true, force: true });
        throw error;
      }
    }, generic);
    const ref = slug ?? draftId;
    if (source["owned"])
      yield* saveBinding(
        ctx,
        base,
        target,
        {
          draftId,
          slug,
          publicUrl: `${base.replace(/\/+$/u, "")}/d/${ref}`,
          versionNumber: version,
        },
        target,
      );
    const rel = relative(baseDir, target);
    const parts = ["tailplan", "upload", shellQuote(rel), ...extraArgs.map(shellQuote)];
    if (!source["owned"]) parts.push("--new");
    return {
      ok: true,
      draftId,
      slug: slug ?? null,
      title: source["title"] ?? null,
      versionNumber: version,
      owned: Boolean(source["owned"]),
      path: target,
      pages: pages.map((page) => page.path),
      uploadCommand: parts.join(" "),
    };
  });

// --- Presentation --------------------------------------------------------------------------------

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

const present = (ctx: Ctx, command: string, json: boolean, result: Rec): void => {
  if (json) {
    ctx.out(`${JSON.stringify("drafts" in result ? result["drafts"] : result)}\n`);
  } else if (command === "list") listText(ctx, listOf(result["drafts"]));
  else if (result["message"]) ctx.out(`${String(result["message"])}\n`);
  else ctx.out(`${JSON.stringify(result, null, 2)}\n`);
};

const urlEncode = (params: ReadonlyArray<readonly [string, string]>): string =>
  params
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value).replace(/%20/gu, "+")}`,
    )
    .join("&");

// --- Dispatch ------------------------------------------------------------------------------------

const readKeyLine = (ctx: Ctx): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    if (ctx.stdinIsTty) ctx.err("API key: ");
    const text = yield* Effect.tryPromise({ try: () => ctx.stdin(), catch: generic });
    return (text.split("\n")[0] ?? "").trim();
  });

const command = (
  ctx: Ctx,
  name: string,
  action: string | undefined,
  parsed: Parsed,
  base: string,
  request: Request,
): Effect.Effect<number, Failure | NetError> =>
  Effect.gen(function* () {
    const json = flag(parsed, "json");
    const done = (result: Rec): number => {
      present(ctx, name, json, result);
      return 0;
    };
    const ref = () => parseDraftRef(parsed.pos[0] ?? "", base);
    const call = (path: string, method = "GET", payload?: unknown, token?: string) =>
      request({
        path,
        method,
        ...(payload === undefined ? {} : { payload }),
        ...(token === undefined ? {} : { token }),
      });

    if (name === "check") return yield* checkCommand(ctx, base, parsed, request);

    if (name === "download") {
      const draft = yield* ref();
      const source = yield* request({ path: `/api/drafts/${draft}/source`, optionalAuth: true });
      if (flag(parsed, "print-source")) {
        ctx.out(`${JSON.stringify(source)}\n`);
        return 0;
      }
      const extra: string[] = [];
      if ((one(parsed, "base-url") ?? "") !== "") extra.push("--base-url", base);
      if (flag(parsed, "allow-insecure-http")) extra.push("--allow-insecure-http");
      const receipt = yield* writeDownloaded(ctx, source, base, extra);
      if (json) ctx.out(`${JSON.stringify(receipt)}\n`);
      else {
        ctx.out(
          `Downloaded ${String(receipt["path"])} (${plural(listOf(receipt["pages"]).length, "page")}, v${String(receipt["versionNumber"])})\n`,
        );
        ctx.out(`Upload: ${String(receipt["uploadCommand"])}\n`);
      }
      return 0;
    }

    if (name === "share") {
      const draft = yield* ref();
      const path = `/api/drafts/${draft}/sharing`;
      const visibility = one(parsed, "visibility");
      const workspace = one(parsed, "workspace");
      const changes: Record<string, string> = {};
      if (visibility !== undefined) changes["visibility"] = visibility;
      if (workspace !== undefined) changes["workspace"] = workspace;
      let result: Rec | undefined =
        Object.keys(changes).length > 0 ? yield* call(path, "POST", changes) : undefined;
      const role = one(parsed, "role") ?? "viewer";
      for (const [kind, values] of [
        ["email", many(parsed, "grant-email")],
        ["tailscale_login", many(parsed, "grant-tailscale")],
        ["group", many(parsed, "grant-group")],
      ] as const)
        for (const value of values)
          result = yield* call(`${path}/grants`, "POST", { type: kind, value, role });
      for (const [kind, values] of [
        ["email", many(parsed, "revoke-email")],
        ["tailscale_login", many(parsed, "revoke-tailscale")],
        ["group", many(parsed, "revoke-group")],
      ] as const)
        for (const value of values)
          result = yield* call(`${path}/grants`, "DELETE", { type: kind, value });
      const shown = result ?? (yield* call(path));
      if (json) ctx.out(`${JSON.stringify(shown)}\n`);
      else {
        ctx.out(
          `${draft}: ${String(shown["visibility"])} in workspace ${String(shown["workspace"])}\n`,
        );
        ctx.out(`  ${String(shown["shareUrl"])}\n`);
        for (const grant of listOf(shown["grants"]).map(recOf))
          ctx.out(
            `  ${String(grant["role"])}: ${String(grant["type"])} ${String(grant["value"])}\n`,
          );
      }
      return 0;
    }

    if (name === "auth") {
      let key = parsed.pos[0];
      if (action === "login" && flag(parsed, "device")) {
        key = yield* deviceLogin(
          ctx,
          (path, method, payload) =>
            request({ path, method, payload, token: "" }).pipe(
              Effect.catchTag("NetError", () => Effect.fail(generic())),
            ),
          one(parsed, "client-name") || defaultClientName(),
          () => configFailure("The server sent a key in an unexpected form."),
        );
      }
      if (action === "logout") {
        const tokenFile = yield* envVar(ctx, "TOKEN_FILE");
        if (tokenFile !== "" || Object.keys(readCredentials(ctx).origins).length === 0)
          rmSync(tokenFile === "" ? join(stateDir(ctx), "token") : tokenFile, { force: true });
        yield* removeCredentials(ctx, base);
        return done({ ok: true, message: "Local credentials removed." });
      }
      if (key === undefined || key === "") {
        if (action === "login") {
          ctx.err(`Or run: pressbed auth login --device --base-url ${base}\n`);
          ctx.err(`Open ${base}/cli/auth\nGenerate a key, then paste it here.\n`);
        }
        key = yield* readKeyLine(ctx);
      }
      if (key === "") return yield* configFailure("No key entered. Nothing saved.");
      const identity = yield* call("/api/me", "GET", undefined, key);
      yield* saveCredentials(ctx, base, key, {
        keyId: strOf(identity["apiKeyId"]),
        accountName: strOf(identity["accountName"]),
        defaultWorkspace: strOf(identity["defaultWorkspace"]),
      });
      return done({
        ok: true,
        message: `Logged in as ${String(identity["accountName"])}.`,
        ...identity,
      });
    }

    if (name === "themes" || name === "typography") return done(yield* call(`/api/${name}`));
    if (name === "whoami") return done(yield* call("/api/me"));
    if (name === "list") {
      const params: Array<readonly [string, string]> = [];
      for (const key of ["view", "q", "sort", "dir", "repo"] as const) {
        const value = one(parsed, key);
        if (value !== undefined && value !== "") params.push([key, value]);
      }
      const tag = one(parsed, "tag");
      if (tag !== undefined)
        params.push([
          "tag",
          yield* singleTag(tag).pipe(Effect.mapError((problem) => configFailure(problem.message))),
        ]);
      if (flag(parsed, "archived")) params.push(["archived", "1"]);
      return done(yield* call(`/api/drafts${params.length > 0 ? `?${urlEncode(params)}` : ""}`));
    }
    if (name === "tag") {
      const draft = yield* ref();
      const changes: Record<string, unknown> = {};
      const bad = (message: string) => configFailure(message);
      const setTags = one(parsed, "set");
      const toArray = (values: ReadonlyArray<string>) => {
        const tags = parseTags(values);
        return isStr(tags) ? Effect.fail(bad(tags)) : Effect.succeed(tags);
      };
      if (setTags !== undefined) changes["tags"] = yield* toArray([setTags]);
      if (many(parsed, "add").length > 0) changes["addTags"] = yield* toArray(many(parsed, "add"));
      if (many(parsed, "remove").length > 0)
        changes["removeTags"] = yield* toArray(many(parsed, "remove"));
      if (Object.keys(changes).length === 0)
        return yield* bad("Give +tag, -tag, or --set a,b to change tags.");
      const result = yield* call(`/api/drafts/${draft}`, "PATCH", changes);
      const tags = listOf(recOf(result["draft"])["tags"]);
      return done({
        ...result,
        message: `Tags for ${draft}: ${tags.length > 0 ? tags.map(String).join(", ") : "none"}`,
      });
    }
    if (name === "archive" || name === "unarchive") {
      const draft = yield* ref();
      const archived = name === "archive";
      const result = yield* call(`/api/drafts/${draft}`, "PATCH", { archived });
      return done({
        ...result,
        message: archived
          ? `Archived ${draft}. It leaves the dashboard. Its links still work.`
          : `Restored ${draft} to the dashboard.`,
      });
    }
    if (name === "keys") {
      if (action === "list") return done(yield* call("/api/api-keys"));
      if (action === "create")
        return done(yield* call("/api/api-keys", "POST", { name: parsed.pos[0] ?? "" }));
      const id = parsed.pos[0] ?? "";
      if (!DRAFT_ID_RE.test(id)) return yield* configFailure("API key ID is invalid.");
      return done(yield* call(`/api/api-keys/${id}/revoke`, "POST", {}));
    }
    if (name === "favorite" || name === "unfavorite") {
      const draft = yield* ref();
      const favorite = name === "favorite";
      const result = yield* call(`/api/drafts/${draft}/favorite`, "POST", { favorite });
      return done({
        ...result,
        message: favorite ? `Added ${draft} to favorites.` : `Removed ${draft} from favorites.`,
      });
    }
    const draft = yield* ref();
    const path = `/api/drafts/${draft}`;
    if (name === "history") return done(yield* call(path));
    if (name === "delete") return done(yield* call(path, "DELETE"));
    return done(yield* call(`${path}/${name}`, "POST", { reason: one(parsed, "reason") ?? null }));
  });

const HELP =
  "usage: pressbed COMMAND [options]\nCommands: auth, whoami, list, history, keys, disable, enable, delete, themes, typography, check, favorite, unfavorite, download, share, tag, archive, unarchive.\n";

/** Run one management command. The result is the exit code. */
export const managementMain = (ctx: Ctx, rawArgv: ReadonlyArray<string>): Effect.Effect<number> => {
  const argv = rewriteTagTokens(rawArgv);
  const name = argv[0] ?? "";
  const choices = ACTIONS[name];
  const action = choices === undefined ? undefined : argv[1];
  const usage = (message: string): number => {
    ctx.err(`${HELP}pressbed ${name}: error: ${message}\n`);
    return EXIT_USAGE;
  };
  if (choices !== undefined && (action === undefined || action.startsWith("-"))) {
    if (action === "-h" || action === "--help") {
      ctx.out(HELP);
      return Effect.succeed(0);
    }
    return Effect.succeed(usage("the following arguments are required: action"));
  }
  if (choices !== undefined && action !== undefined && !choices.includes(action))
    return Effect.succeed(
      usage(
        `argument action: invalid choice: '${action}' (choose from ${choices.map((item) => `'${item}'`).join(", ")})`,
      ),
    );
  const spec = specFor(name, action);
  if (spec === undefined) return Effect.succeed(usage("unknown command"));
  const parsed = parseArgv(argv.slice(choices === undefined ? 1 : 2), spec);
  if (!isParsed(parsed)) return Effect.succeed(usage(parsed));
  if (flag(parsed, "help")) {
    ctx.out(HELP);
    return Effect.succeed(0);
  }
  const json = flag(parsed, "json");
  return Effect.gen(function* () {
    const flagged = one(parsed, "base-url");
    const configured =
      flagged !== undefined && flagged !== ""
        ? flagged
        : (yield* envVar(ctx, "BASE_URL")) || (yield* defaultBaseUrl(ctx));
    const base = yield* validateBaseUrl(configured, flag(parsed, "allow-insecure-http"));
    return yield* command(ctx, name, action, parsed, base, makeRequest(ctx, base));
  }).pipe(
    Effect.catchTag("NetError", () => Effect.fail(generic())),
    Effect.mapError((problem) => failure("management", problem.message)),
    Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))),
  );
};
