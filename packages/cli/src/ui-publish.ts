/**
 * `pressbed ui publish FILE`: bundle, strictly verify, optionally run visual verification, run the
 * local upload preflight check, optionally write `--out`, and publish through `upload.ts`.
 * Fails before any upload network request if bundling, verify, visual, or preflight checks fail.
 */
import { validateUpload } from "@pressbed/core/html-validator";
import { TARGETS, bundle } from "@pressbed/ui/bundler";
import type { Target } from "@pressbed/ui/bundler";
import type { LintIssue } from "@pressbed/ui/lint";
import { verifyHtml } from "@pressbed/ui/verify";
import {
  DEFAULT_VISUAL_THEMES,
  resolveVisualViewportsEffect,
  verifyVisualHtmlEffect,
} from "@pressbed/ui/visual";
import type { VisualTheme } from "@pressbed/ui/visual";
import { Effect, Option, Result } from "effect";
import { resolve } from "node:path";
import { choice, flag, isParsed, many, one, opts, parseArgv } from "./args.ts";
import type { ArgSpec } from "./args.ts";
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  atomicWrite,
  emitFailure,
  emitJson,
  expandUser,
  failure,
  isFile,
  isRec,
  isStr,
  jsonOf,
  pagePathProblem,
  parseTags,
  readUtf8,
  resolveReal,
  slugProblem,
  tryOption,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { baseUrlFor } from "./state.ts";
import {
  GRANT_ROLES,
  VISIBILITIES,
  defaultTagsFromEnv,
  publish,
  sharingOptions,
} from "./upload.ts";

export const UI_PUBLISH_USAGE = `usage: pressbed ui publish FILE [options]

Bundle, verify, check, and publish a Pressbed UI HTML page atomically.

options:
  --target ${TARGETS.join("|")}   bundle target (default: standalone)
  --allow-custom-js                 allow sandboxed inline author scripts with interactive=app
  --allow-external-assets           allow external http(s) assets
  --no-strict                       allow verify warnings without failing
  --out PATH                        also write bundled HTML to PATH
  --visual                          run visual verification before upload
  --visual-viewports LIST           comma-separated viewport specs for visual verification
  --visual-themes LIST              comma-separated theme specs for visual verification
  --base-url, --api-url URL         Pressbed server URL
  --new                             create a fresh draft
  --draft ID                        update exactly this draft id
  --slug SLUG                       set or update a custom URL slug
  --description TEXT                set a stable draft description
  --tag TAG                         tag the draft (repeatable or comma-separated)
  --workspace NAME                  put a new draft in this workspace
  --visibility ${VISIBILITIES.join("|")}
  --grant-email EMAIL               share with a verified email (repeatable)
  --grant-tailscale LOGIN           share with a Tailscale login (repeatable)
  --grant-group GROUP               share with a sign-in group (repeatable)
  --grant-role ${GRANT_ROLES.join("|")}
  --favorite                        pin the draft as a favorite
  --metadata-file PATH              read source provenance from a JSON file
  --allow-insecure-http             allow bearer-token uploads to HTTP outside safe ranges
  --json                            emit one machine-readable JSON object
`;

export const UI_PUBLISH_SPEC: ArgSpec = {
  opts: [
    choice("target", TARGETS),
    ...opts("flag", "allow-custom-js", "allow-external-assets", "no-strict", "visual"),
    ...opts("one", "out", "visual-viewports", "visual-themes"),
    { names: ["--base-url", "--api-url"], kind: "one" },
    ...opts("flag", "new", "favorite", "allow-insecure-http", "json"),
    ...opts("one", "draft", "slug", "description", "workspace", "metadata-file"),
    choice("visibility", VISIBILITIES),
    ...opts("many", "tag", "grant-email", "grant-tailscale", "grant-group"),
    choice("grant-role", GRANT_ROLES),
  ],
  positionals: [{ name: "file" }],
};

interface VisualCheckInput {
  readonly html: string;
  readonly source: string;
  readonly viewports?: ReadonlyArray<string> | undefined;
  readonly themes?: ReadonlyArray<string> | undefined;
  readonly strict: boolean;
}

interface VisualCheckResult {
  readonly ok: boolean;
  readonly exitCode?: number | undefined;
  readonly defects?: ReadonlyArray<unknown> | undefined;
  readonly defectCount?: number | undefined;
  readonly error?: string | undefined;
  readonly summary?: Rec | undefined;
  readonly browserUnavailable?: boolean | undefined;
}

interface UiPublishDeps {
  readonly runVisual?: (input: VisualCheckInput) => Promise<VisualCheckResult>;
}

const parseTarget = (value: string | undefined): Target =>
  TARGETS.find((candidate) => candidate === value) ?? "standalone";

const parseList = (value: string | undefined): ReadonlyArray<string> | undefined => {
  if (value === undefined) return undefined;
  const items = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return items.length > 0 ? items : undefined;
};

const formatVerifyIssue = (source: string, kind: "error" | "warning", item: LintIssue): string => {
  const where = item.line === undefined ? `${source}: ` : `${source}:${item.line}: `;
  const fix = item.fix === undefined ? "" : ` Fix: ${item.fix}`;
  return `${where}${kind} ${item.code}: ${item.message}${fix}\n`;
};

const resolveThemes = (
  raw: ReadonlyArray<string> | undefined,
): { readonly themes?: ReadonlyArray<VisualTheme>; readonly error?: string } => {
  if (raw === undefined || raw.length === 0) return { themes: DEFAULT_VISUAL_THEMES };
  const out: Array<VisualTheme> = [];
  const seen = new Set<VisualTheme>();
  for (const item of raw) {
    const token = item.trim().toLowerCase();
    if (token === "all" || token === "both") {
      for (const mode of DEFAULT_VISUAL_THEMES) {
        if (!seen.has(mode)) {
          seen.add(mode);
          out.push(mode);
        }
      }
      continue;
    }
    if (token === "light" || token === "dark") {
      if (!seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
      continue;
    }
    return { error: `Unknown visual theme "${item}". Expected light, dark, or both.` };
  }
  return { themes: out };
};

const defaultRunVisual = (input: VisualCheckInput): Effect.Effect<VisualCheckResult> =>
  Effect.gen(function* () {
    const viewportsRes = yield* Effect.result(
      resolveVisualViewportsEffect(input.viewports?.join(",")),
    );
    if (Result.isFailure(viewportsRes)) {
      return {
        ok: false,
        exitCode: EXIT_USAGE,
        error: viewportsRes.failure.message,
      };
    }
    const themeRes = resolveThemes(input.themes);
    if (themeRes.error !== undefined) {
      return {
        ok: false,
        exitCode: EXIT_USAGE,
        error: themeRes.error,
      };
    }
    const outcome = yield* Effect.result(
      verifyVisualHtmlEffect(input.html, {
        viewports: viewportsRes.success,
        themes: themeRes.themes,
      }),
    );
    if (Result.isFailure(outcome)) {
      return {
        ok: false,
        browserUnavailable: true,
        exitCode: EXIT_USAGE,
        error: outcome.failure.message,
      };
    }
    const res = outcome.success;
    return {
      ok: res.ok,
      defects: res.score.defects,
      defectCount: res.score.defect_count,
      summary: {
        ok: res.ok,
        viewCount: res.viewCount,
        runtimeMs: res.runtimeMs,
        overall_score: res.score.overall_score,
        pixel_visibility_score: res.score.pixel_visibility_score,
        layout_alignment_score: res.score.layout_alignment_score,
        control_craft_score: res.score.control_craft_score,
        defectCount: res.score.defect_count,
      },
    };
  });

/** `pressbed ui publish FILE`. `argv` has no leading `ui publish`. */
export const uiPublishMain = (
  ctx: Ctx,
  argv: ReadonlyArray<string>,
  deps?: UiPublishDeps,
): Effect.Effect<number> => {
  const json = argv.includes("--json");
  const usage = (message: string): Failure =>
    failure("usage", `Invalid arguments: ${message}`, { exit: EXIT_USAGE });
  const stop = (category: string, message: string): Failure =>
    failure(category, message, { exit: EXIT_USAGE });

  const run = Effect.gen(function* () {
    const parsed = parseArgv(argv, UI_PUBLISH_SPEC);
    if (!isParsed(parsed)) return yield* usage(parsed);
    if (flag(parsed, "help")) {
      ctx.out(UI_PUBLISH_USAGE);
      return EXIT_OK;
    }

    const draftFlags = parsed.seen.filter((name) => name === "--draft" || name === "--new");
    if (draftFlags.includes("--draft") && draftFlags.includes("--new")) {
      const [first, second] = draftFlags;
      return yield* usage(`argument ${second}: not allowed with argument ${first}`);
    }
    const forceNew = flag(parsed, "new");
    let slug = one(parsed, "slug");
    if (forceNew && slug !== undefined) {
      return yield* usage("--new cannot be combined with --slug.");
    }
    if (slug !== undefined) {
      slug = slug.trim().toLowerCase();
      const problem = slugProblem(slug);
      if (problem !== undefined) return yield* stop("usage", `Invalid slug: ${problem}`);
    }
    const tags = parseTags(many(parsed, "tag"));
    if (isStr(tags)) return yield* usage(tags);

    const fileArg = parsed.pos[0];
    if (fileArg === undefined) return yield* usage("the following arguments are required: file");
    const source = resolveReal(ctx, fileArg);
    if (!isFile(source)) {
      return yield* stop("file", `File does not exist or is not a regular file: ${source}`);
    }
    if (!/\.html?$/iu.test(source)) {
      return yield* stop("file", "Unsupported file type; use .html or .htm.");
    }

    let metadata: Rec | undefined;
    const metadataFile = one(parsed, "metadata-file");
    if (metadataFile !== undefined && metadataFile !== "") {
      const text = tryOption(() => readUtf8(resolve(ctx.cwd, expandUser(ctx, metadataFile))));
      const data = Option.isSome(text) ? jsonOf(text.value) : undefined;
      if (!isRec(data)) return yield* stop("file", "Metadata file must contain a JSON object.");
      metadata = data;
    }

    const rawHtml = yield* Effect.try({
      try: () => readUtf8(source),
      catch: () =>
        failure("file", "Input file is not valid UTF-8; convert it to UTF-8, then retry."),
    });

    const target = parseTarget(one(parsed, "target"));
    const [bundledHtml, meta] = bundle(rawHtml, target);

    const allowCustomJs = flag(parsed, "allow-custom-js");
    const allowExternalAssets = flag(parsed, "allow-external-assets");
    const strict = !flag(parsed, "no-strict");
    const report = verifyHtml(bundledHtml, { allowCustomJs, allowExternalAssets });
    if (report.errors.length > 0 || (strict && report.warnings.length > 0)) {
      if (json) {
        emitJson(ctx, {
          ok: false,
          stage: "verify",
          errors: report.errors,
          warnings: report.warnings,
          slotCount: report.slotCount,
          uiCssBytes: meta.uiCssBytes,
        });
      } else {
        for (const item of report.errors) ctx.err(formatVerifyIssue(source, "error", item));
        for (const item of report.warnings) ctx.err(formatVerifyIssue(source, "warning", item));
        ctx.err(
          `${source}: ${report.errors.length} errors, ${report.warnings.length} warnings, ${report.slotCount} slots, ${meta.uiCssBytes} CSS bytes.\n`,
        );
      }
      return EXIT_FAILED;
    }

    let visualSummary: Rec | undefined;
    if (flag(parsed, "visual")) {
      const viewports = parseList(one(parsed, "visual-viewports"));
      const themes = parseList(one(parsed, "visual-themes"));
      const visualInput: VisualCheckInput = {
        html: bundledHtml,
        source,
        ...(viewports === undefined ? {} : { viewports }),
        ...(themes === undefined ? {} : { themes }),
        strict,
      };
      const injected = deps?.runVisual;
      const visualResult =
        injected === undefined
          ? yield* defaultRunVisual(visualInput)
          : yield* Effect.tryPromise({
              try: () => injected(visualInput),
              catch: (thrown): VisualCheckResult => {
                const message =
                  isRec(thrown) && isStr(thrown["message"])
                    ? thrown["message"]
                    : "Visual verification failed unexpectedly.";
                return { ok: false, error: message };
              },
            }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
      const defects = visualResult.defects ?? [];
      const defectCount = visualResult.defectCount ?? defects.length;
      const browserUnavailable =
        visualResult.browserUnavailable === true || visualResult.exitCode === EXIT_USAGE;
      if (browserUnavailable || !visualResult.ok || defectCount > 0) {
        const errorMessage =
          visualResult.error ??
          (browserUnavailable
            ? "Browser unavailable for visual verification."
            : `Visual verification failed with ${defectCount} defect(s).`);
        if (json) {
          emitJson(ctx, {
            ok: false,
            stage: "visual",
            error: errorMessage,
            defects,
            defectCount,
            ...(browserUnavailable ? { browserUnavailable: true } : {}),
          });
        } else {
          ctx.err(`Visual verification failed: ${errorMessage}\n`);
        }
        return browserUnavailable ? EXIT_USAGE : EXIT_FAILED;
      }
      visualSummary = visualResult.summary ?? { ok: true, defectCount };
    }

    const local = validateUpload([{ path: "index.html", html: bundledHtml }], { pagePathProblem });
    if (!local.ok) {
      if (json) {
        emitJson(ctx, {
          ok: false,
          stage: "check",
          issues: local.issues,
          errors: local.errors,
          warnings: local.warnings,
        });
      } else {
        for (const item of local.errors) ctx.err(`Error: ${item}\n`);
        for (const item of local.warnings) ctx.err(`Warning: ${item}\n`);
      }
      return EXIT_FAILED;
    }

    const outPath = one(parsed, "out");
    if (outPath !== undefined && outPath !== "") {
      const targetPath = resolve(ctx.cwd, expandUser(ctx, outPath));
      yield* Effect.try({
        try: () => atomicWrite(targetPath, bundledHtml, 0o644),
        catch: () => failure("file", `Could not write bundled HTML to ${targetPath}.`),
      });
    }

    if (!json) {
      for (const item of report.warnings) ctx.err(formatVerifyIssue(source, "warning", item));
    }

    const allowInsecureHttp = flag(parsed, "allow-insecure-http");
    const base = yield* baseUrlFor(ctx, one(parsed, "base-url"), allowInsecureHttp);
    const defaultTags = yield* defaultTagsFromEnv(ctx);

    const extraResult: Rec = {
      uiCssBytes: meta.uiCssBytes,
      slotCount: report.slotCount,
      verified: true,
      ...(visualSummary === undefined ? {} : { visual: visualSummary }),
      ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
    };

    const code = yield* publish(
      ctx,
      {
        source,
        files: undefined,
        filenameOverride: undefined,
        base,
        explicitDraftId: one(parsed, "draft"),
        forceNew,
        allowInsecureHttp,
        description: one(parsed, "description"),
        metadata,
        theme: undefined,
        pack: undefined,
        archetype: undefined,
        documentType: undefined,
        layout: undefined,
        typography: undefined,
        mode: undefined,
        slug,
        sharing: sharingOptions(parsed),
        tags,
        defaultTags,
        favorite: flag(parsed, "favorite"),
        htmlOverride: bundledHtml,
        extraResult,
      },
      json,
    );
    if (code === EXIT_OK && !json) {
      const visualNote = visualSummary === undefined ? "" : ", visual ok";
      ctx.out(
        `UI CSS: ${meta.uiCssBytes} bytes, ${report.slotCount} slots${visualNote}, verified\n`,
      );
    }
    return code;
  });

  return run.pipe(Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))));
};
