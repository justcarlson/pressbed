#!/usr/bin/env node
/**
 * The deterministic half of the council. It drives a real Chromium over every surface, viewport
 * and theme, runs the pure checks in `checks.ts` on what it measures, runs the desktop-dark
 * flows, and writes PNGs, `manifest.json`, `audit.json` and a self-contained `contact-sheet.html`.
 *
 *   node packages/evals-ui/src/capture-and-audit.ts --out <dir> [--base-url <url>] [--filter a,b]
 *
 * With no `--base-url` it boots the seeded server in-process. With one, give the session with
 * `--cookie name=value`, optional `--empty-cookie name=value`, and the draft ids with
 * `--living-draft` and `--shared-draft`. It exits 1 when a check fails, unless `--no-fail`.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import type { Browser } from "playwright-core";
import { runCaptureChecks } from "./checks.ts";
import type { CaptureCheck, Outcome, PageLog } from "./checks.ts";
import { renderContactSheet } from "./contact-sheet.ts";
import type { Thumbnail } from "./contact-sheet.ts";
import { FileError, describe, loadRubric, writeText } from "./files.ts";
import { flowDelete, flowSearch, flowShare, flowTheme } from "./flows.ts";
import { measurePage } from "./measure.ts";
import { CaptureManifest, DeterministicAuditReport } from "./schema.ts";
import type {
  CaptureManifestType,
  CheckIdType,
  DeterministicAuditReportType,
  RubricType,
  SurfaceCheckResultType,
  SurfaceIdType,
  ThemeIdType,
  ViewportIdType,
} from "./schema.ts";
import { SeedError, startSeeded } from "./seed.ts";
import type { SessionCookie } from "./seed.ts";

export class AuditError extends Schema.TaggedError<AuditError>()("AuditError", {
  message: Schema.String,
}) {}

const CHROMIUM = "/usr/bin/chromium";
const THEME_COOKIE = "tailplan_theme";
const NAVIGATION_MS = 20_000;
const HYDRATE_MS = 4_000;
const CONCURRENCY = 4;

// --- Arguments ---------------------------------------------------------------------------------

export interface AuditArgs {
  readonly out: string;
  readonly baseUrl: string | undefined;
  readonly filter: ReadonlyArray<string>;
  readonly cookie: SessionCookie | undefined;
  readonly emptyCookie: SessionCookie | undefined;
  readonly livingDraft: string | undefined;
  readonly sharedDraft: string | undefined;
  readonly noFail: boolean;
}

const parseCookie = (text: string): SessionCookie | undefined => {
  const at = text.indexOf("=");
  return at <= 0 ? undefined : { name: text.slice(0, at), value: text.slice(at + 1) };
};

export const parseAuditArgs = (argv: ReadonlyArray<string>): Effect.Effect<AuditArgs, AuditError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    let noFail = false;
    const flags = new Set([
      "--out",
      "--base-url",
      "--filter",
      "--cookie",
      "--empty-cookie",
      "--living-draft",
      "--shared-draft",
    ]);
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (arg === "--no-fail") {
        noFail = true;
      } else if (flags.has(arg)) {
        const value = argv[(index += 1)];
        if (value === undefined) {
          return yield* new AuditError({ message: `${arg} needs a value.` });
        }
        values.set(arg, value);
      } else {
        return yield* new AuditError({ message: `Unknown argument: ${arg}` });
      }
    }
    const cookie = values.has("--cookie") ? parseCookie(values.get("--cookie") ?? "") : undefined;
    const emptyCookie = values.has("--empty-cookie")
      ? parseCookie(values.get("--empty-cookie") ?? "")
      : undefined;
    const baseUrl = values.get("--base-url");
    if (baseUrl !== undefined && cookie === undefined) {
      return yield* new AuditError({ message: "--base-url needs --cookie name=value." });
    }
    return {
      out: resolve(
        values.get("--out") ??
          join(tmpdir(), "pressbed-ui-evals", new Date().toISOString().replace(/[:.]/g, "-")),
      ),
      baseUrl: baseUrl?.replace(/\/+$/, ""),
      filter: (values.get("--filter") ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== ""),
      cookie,
      emptyCookie,
      livingDraft: values.get("--living-draft"),
      sharedDraft: values.get("--shared-draft"),
      noFail,
    };
  });

// --- Targets -----------------------------------------------------------------------------------

export interface Target {
  readonly baseUrl: string;
  readonly cookie: SessionCookie | undefined;
  readonly emptyCookie: SessionCookie | undefined;
  readonly livingDraft: string;
  readonly sharedDraft: string;
}

const resolvePath = (path: string, target: Target): string =>
  path
    .replace("{livingDraftWithGit}", target.livingDraft)
    .replace("{sharedDraft}", target.sharedDraft);

/** A filter matches `surface/viewport/theme` by substring. No filter matches everything. */
export const matchesFilter = (filter: ReadonlyArray<string>, key: string): boolean =>
  filter.length === 0 || filter.some((part) => key.includes(part));

interface Job {
  readonly surface: RubricType["surfaces"][number];
  readonly viewport: RubricType["viewports"][number];
  readonly theme: ThemeIdType;
}

const planJobs = (rubric: RubricType, filter: ReadonlyArray<string>): ReadonlyArray<Job> =>
  rubric.surfaces.flatMap((surface) =>
    rubric.viewports.flatMap((viewport) =>
      rubric.themes
        .filter((theme) => matchesFilter(filter, `${surface.id}/${viewport.id}/${theme}`))
        .map((theme) => ({ surface, viewport, theme })),
    ),
  );

// --- Browser -----------------------------------------------------------------------------------

const attempt = <A>(label: string, run: () => Promise<A>): Effect.Effect<A, AuditError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new AuditError({ message: `${label}: ${describe(cause)}` }),
  });

const newContext = (browser: Browser, target: Target, job: Job) => {
  const session =
    job.surface.session === "owner"
      ? target.cookie
      : job.surface.session === "empty"
        ? target.emptyCookie
        : undefined;
  return browser
    .newContext({
      viewport: { width: job.viewport.width, height: job.viewport.height },
      hasTouch: job.viewport.hasTouch,
      isMobile: job.viewport.isMobile,
      colorScheme: job.theme,
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
    })
    .then(async (context) => {
      await context.addCookies([
        { name: THEME_COOKIE, value: job.theme, url: target.baseUrl },
        ...(session === undefined
          ? []
          : [{ name: session.name, value: session.value, url: target.baseUrl }]),
      ]);
      return context;
    });
};

interface CaptureOutput {
  readonly job: Job;
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly thumbnail: Thumbnail;
  readonly checks: ReadonlyArray<CaptureCheck>;
}

const fileName = (job: Job): string => `${job.surface.id}__${job.viewport.id}__${job.theme}.png`;

const captureOne = (browser: Browser, target: Target, rubric: RubricType, out: string, job: Job) =>
  attempt(`${job.surface.id}/${job.viewport.id}/${job.theme}`, async (): Promise<CaptureOutput> => {
    const context = await newContext(browser, target, job);
    const page = await context.newPage();
    const log = {
      consoleErrors: [] as Array<string>,
      pageErrors: [] as Array<string>,
      httpErrors: [] as Array<string>,
    };
    page.on("console", (message) => {
      if (message.type() === "error") {
        log.consoleErrors.push(message.text());
      }
    });
    page.on("pageerror", (error) => {
      log.pageErrors.push(describe(error));
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        log.httpErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
      }
    });
    const url = `${target.baseUrl}${resolvePath(job.surface.path, target)}`;
    const response = await page.goto(url, { waitUntil: "networkidle", timeout: NAVIGATION_MS });
    if (
      response !== null &&
      response.status() >= 400 &&
      !log.httpErrors.some((entry) => entry.startsWith(`${response.status()}`))
    ) {
      log.httpErrors.push(`${response.status()} ${new URL(url).pathname}`);
    }
    if (job.surface.hydrated) {
      await page
        .locator("#app > *")
        .first()
        .waitFor({ timeout: HYDRATE_MS })
        .then(
          () => undefined,
          () => undefined,
        );
    }
    await page.waitForTimeout(150);
    const measure = await measurePage(page, job.theme);
    const png = await page.screenshot({ fullPage: true, type: "png" });
    const jpeg = await page.screenshot({ type: "jpeg", quality: 40 });
    await context.close();

    const file = fileName(job);
    mkdirSync(join(out, "captures"), { recursive: true });
    writeFileSync(join(out, "captures", file), png);
    const plan = {
      rubric,
      theme: job.theme,
      viewportId: job.viewport.id,
      surfaceId: job.surface.id,
      hydrated: job.surface.hydrated,
    };
    const checks: ReadonlyArray<CaptureCheck> = runCaptureChecks(
      plan,
      measure,
      log satisfies PageLog,
    );
    return {
      job,
      file,
      sha256: createHash("sha256").update(png).digest("hex"),
      bytes: png.byteLength,
      thumbnail: {
        surface: job.surface.id,
        viewport: job.viewport.id,
        theme: job.theme,
        file,
        dataUri: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
      },
      checks,
    };
  });

// --- Flows -------------------------------------------------------------------------------------

interface FlowSpec {
  readonly check: CheckIdType;
  readonly surface: SurfaceIdType;
  readonly run: (page: import("playwright-core").Page) => Promise<Outcome>;
}

const FLOWS: ReadonlyArray<FlowSpec> = [
  { check: "flow-search", surface: "dashboard", run: flowSearch },
  { check: "flow-theme", surface: "dashboard", run: flowTheme },
  { check: "flow-share", surface: "dashboard", run: flowShare },
  { check: "flow-delete", surface: "draft-detail", run: flowDelete },
];

const runFlow = (
  browser: Browser,
  target: Target,
  rubric: RubricType,
  spec: FlowSpec,
): Effect.Effect<SurfaceCheckResultType, AuditError> =>
  attempt(spec.check, async (): Promise<SurfaceCheckResultType> => {
    const surface = rubric.surfaces.find((entry) => entry.id === spec.surface);
    const viewport = rubric.viewports.find((entry) => entry.id === "desktop");
    if (surface === undefined || viewport === undefined) {
      return {
        surface: spec.surface,
        viewport: "desktop",
        theme: "dark",
        check: spec.check,
        pass: false,
        detail: "The rubric has no such surface or no desktop viewport.",
      };
    }
    const job: Job = { surface, viewport, theme: "dark" };
    const context = await newContext(browser, target, job);
    const page = await context.newPage();
    await page.goto(`${target.baseUrl}${resolvePath(surface.path, target)}`, {
      waitUntil: "networkidle",
      timeout: NAVIGATION_MS,
    });
    await page
      .locator("#app > *")
      .first()
      .waitFor({ timeout: HYDRATE_MS })
      .then(
        () => undefined,
        () => undefined,
      );
    const outcome = await spec.run(page).then(
      (value) => value,
      (cause: unknown): Outcome => ({ pass: false, detail: `flow threw: ${describe(cause)}` }),
    );
    await context.close();
    return {
      surface: spec.surface,
      viewport: "desktop",
      theme: "dark",
      check: spec.check,
      ...outcome,
    };
  });

// --- Run ---------------------------------------------------------------------------------------

const decodeReport = Schema.decodeUnknownSync(DeterministicAuditReport);
const decodeManifest = Schema.decodeUnknownSync(CaptureManifest);

export interface RunResult {
  readonly report: DeterministicAuditReportType;
  readonly manifest: CaptureManifestType;
  readonly thumbnails: ReadonlyArray<Thumbnail>;
}

/** Aggregate raw results into the report summary. Pure. */
export const summarize = (
  results: ReadonlyArray<SurfaceCheckResultType>,
): DeterministicAuditReportType["summary"] => {
  const failed = results.filter((result) => !result.pass);
  const failedByCheck: Record<string, number> = {};
  for (const result of failed) {
    failedByCheck[result.check] = (failedByCheck[result.check] ?? 0) + 1;
  }
  return {
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    passRate: results.length === 0 ? 0 : (results.length - failed.length) / results.length,
    failedByCheck,
  };
};

export const runAudit = (
  args: AuditArgs,
  rubric: RubricType,
  target: Target,
  runId: string,
): Effect.Effect<RunResult, AuditError> =>
  Effect.acquireUseRelease(
    attempt("launch chromium", () =>
      chromium.launch({ executablePath: CHROMIUM, args: ["--no-sandbox"], headless: true }),
    ),
    (browser) =>
      Effect.gen(function* () {
        const jobs = planJobs(rubric, args.filter);
        if (jobs.length === 0) {
          return yield* new AuditError({ message: "The filter matches no capture." });
        }
        const captures = yield* Effect.forEach(
          jobs,
          (job) => captureOne(browser, target, rubric, args.out, job),
          { concurrency: CONCURRENCY },
        );
        const flowSpecs = FLOWS.filter((spec) =>
          matchesFilter(args.filter, `${spec.surface}/desktop/dark`),
        );
        const flowResults = yield* Effect.forEach(
          flowSpecs,
          (spec) => runFlow(browser, target, rubric, spec),
          { concurrency: 1 },
        );
        const captureResults = captures.flatMap((capture) =>
          capture.checks.map((check): SurfaceCheckResultType => ({
            surface: capture.job.surface.id,
            viewport: capture.job.viewport.id as ViewportIdType,
            theme: capture.job.theme,
            check: check.check,
            ...check.outcome,
          })),
        );
        const results = [...captureResults, ...flowResults];
        const generatedAt = new Date().toISOString();
        const report = decodeReport({
          runId,
          baseUrl: target.baseUrl,
          rubricVersion: rubric.version,
          generatedAt,
          results,
          summary: summarize(results),
        });
        const manifest = decodeManifest({
          runId,
          rubricVersion: rubric.version,
          generatedAt,
          captures: captures.map((capture) => ({
            surface: capture.job.surface.id,
            viewport: capture.job.viewport.id,
            theme: capture.job.theme,
            file: `captures/${capture.file}`,
            sha256: capture.sha256,
            bytes: capture.bytes,
          })),
        });
        return { report, manifest, thumbnails: captures.map((capture) => capture.thumbnail) };
      }),
    (browser) => Effect.promise(() => browser.close()).pipe(Effect.catchCause(() => Effect.void)),
  );

// --- Main --------------------------------------------------------------------------------------

const resolveTarget = (
  args: AuditArgs,
): Effect.Effect<Target, AuditError | SeedError, import("effect").Scope.Scope> =>
  args.baseUrl === undefined
    ? startSeeded.pipe(
        Effect.map((server): Target => ({
          baseUrl: server.baseUrl,
          cookie: server.ownerCookie,
          emptyCookie: server.emptyCookie,
          livingDraft: server.ids.livingWithGit,
          sharedDraft: server.ids.shared,
        })),
      )
    : Effect.succeed({
        baseUrl: args.baseUrl,
        cookie: args.cookie,
        emptyCookie: args.emptyCookie ?? args.cookie,
        livingDraft: args.livingDraft ?? "missing-living-draft",
        sharedDraft: args.sharedDraft ?? "missing-shared-draft",
      });

export const auditMain = (
  argv: ReadonlyArray<string>,
): Effect.Effect<number, AuditError | FileError | SeedError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const args = yield* parseAuditArgs(argv);
      const rubric = yield* loadRubric();
      const target = yield* resolveTarget(args);
      const runId = `ui-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      const { report, manifest, thumbnails } = yield* runAudit(args, rubric, target, runId);
      yield* writeText(join(args.out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      yield* writeText(join(args.out, "audit.json"), `${JSON.stringify(report, null, 2)}\n`);
      yield* writeText(
        join(args.out, "contact-sheet.html"),
        renderContactSheet(report, thumbnails),
      );
      yield* Effect.sync(() => {
        const { summary } = report;
        const lines = [
          `${manifest.captures.length} captures, ${summary.passed}/${summary.total} checks pass -> ${args.out}`,
          ...Object.entries(summary.failedByCheck)
            .sort((a, b) => b[1] - a[1])
            .map(([check, count]) => `  ${check}: ${count} failed`),
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
      });
      return report.summary.failed > 0 && !args.noFail ? 1 : 0;
    }),
  );

if (import.meta.main) {
  const program = auditMain(process.argv.slice(2)).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => {
        process.stderr.write(`${failure.message}\n`);
        return 2;
      }),
    ),
    Effect.tap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(program, { disableErrorReporting: true });
}
