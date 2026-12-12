#!/usr/bin/env node
/**
 * The deterministic half of the council. It drives a real Chromium over every surface, viewport
 * and theme, runs the pure checks in `checks.ts` on what it measures, runs the desktop-dark
 * flows, and writes PNGs, `manifest.json`, `audit.json` and a self-contained `contact-sheet.html`.
 * Each base capture with a header also writes `captures/header__<name>.png`, a 1:1 topbar crop.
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
import type { CaptureCheck, PageLog } from "./checks.ts";
import { renderContactSheet } from "./contact-sheet.ts";
import type { Thumbnail } from "./contact-sheet.ts";
import { FileError, describe, loadRubric, writeText } from "./files.ts";
import {
  FLOW_RUNNERS,
  FlowAssertion,
  NAVIGATION_MS,
  guarded,
  openState,
  waitReady,
} from "./flows.ts";
import { measurePage } from "./measure.ts";
import { CaptureManifest, DeterministicAuditReport } from "./schema.ts";
import type {
  CaptureManifestType,
  DeterministicAuditReportType,
  RubricType,
  StateIdType,
  SurfaceCheckResultType,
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
const CONCURRENCY = 4;
/** The height of the 1:1 header closeup. */
const HEADER_CROP_PX = 112;

// --- Arguments ---------------------------------------------------------------------------------

export interface AuditArgs {
  readonly out: string;
  readonly baseUrl: string | undefined;
  readonly filter: ReadonlyArray<string>;
  readonly cookie: SessionCookie | undefined;
  readonly emptyCookie: SessionCookie | undefined;
  readonly libraryCookie: SessionCookie | undefined;
  /** Library ids by key (`video`, `image`, ...), from `--library-ids video=ID,image=ID`. */
  readonly library: Readonly<Record<string, string>>;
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
      "--library-cookie",
      "--library-ids",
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
    const libraryCookie = values.has("--library-cookie")
      ? parseCookie(values.get("--library-cookie") ?? "")
      : undefined;
    const library: Record<string, string> = {};
    for (const pair of (values.get("--library-ids") ?? "").split(",")) {
      const at = pair.indexOf("=");
      if (at > 0) library[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
    }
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
      libraryCookie,
      library,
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
  readonly libraryCookie: SessionCookie | undefined;
  readonly library: Readonly<Record<string, string>>;
  readonly livingDraft: string;
  readonly sharedDraft: string;
}

const resolvePath = (path: string, target: Target): string =>
  path
    .replace("{livingDraftWithGit}", target.livingDraft)
    .replace("{sharedDraft}", target.sharedDraft)
    .replace(
      /\{library:([a-zA-Z]+)\}/g,
      (_match, key: string) => target.library[key] ?? `missing-library-${key}`,
    );

/**
 * A filter matches `surface/viewport/theme[/state-or-flow]` by substring. No filter matches
 * everything. A base capture's key has no suffix, so `draft-share/desktop` also selects the
 * overlay states and flows on that surface and viewport.
 */
export const matchesFilter = (filter: ReadonlyArray<string>, key: string): boolean =>
  filter.length === 0 || filter.some((part) => key.includes(part));

interface Job {
  readonly surface: RubricType["surfaces"][number];
  readonly state: StateIdType;
  readonly viewport: RubricType["viewports"][number];
  readonly theme: ThemeIdType;
}

const jobKey = (job: Job): string =>
  `${job.surface.id}/${job.viewport.id}/${job.theme}${job.state === "base" ? "" : `/${job.state}`}`;

const planJobs = (rubric: RubricType, filter: ReadonlyArray<string>): ReadonlyArray<Job> => {
  const base = rubric.surfaces.flatMap((surface) =>
    rubric.viewports.flatMap((viewport) =>
      rubric.themes.map((theme): Job => ({ surface, state: "base", viewport, theme })),
    ),
  );
  const states = rubric.states.flatMap((state) => {
    const surface = rubric.surfaces.find((entry) => entry.id === state.surface);
    return surface === undefined
      ? []
      : rubric.viewports.flatMap((viewport) =>
          rubric.themes.map((theme): Job => ({ surface, state: state.id, viewport, theme })),
        );
  });
  return [...base, ...states].filter((job) => matchesFilter(filter, jobKey(job)));
};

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
        : job.surface.session === "library"
          ? target.libraryCookie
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
      // Before any navigation: `entry.ts` reads `navigator.platform` once, as the page loads, to
      // pick the ⌘K or Ctrl K label. Chromium on Linux would otherwise report "Linux x86_64".
      await context.addInitScript((platform: string) => {
        Object.defineProperty(navigator, "platform", { get: () => platform, configurable: true });
      }, job.viewport.platform ?? "MacIntel");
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

export const fileName = (job: {
  readonly surface: { readonly id: string };
  readonly state: StateIdType;
  readonly viewport: { readonly id: string };
  readonly theme: ThemeIdType;
}): string =>
  `${job.surface.id}${job.state === "base" ? "" : `~${job.state}`}__${job.viewport.id}__${job.theme}.png`;

const captureOne = (browser: Browser, target: Target, rubric: RubricType, out: string, job: Job) =>
  attempt(jobKey(job), async (): Promise<CaptureOutput> => {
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
      // A hydration timeout fails the whole run: a page that never hydrated is not audited.
      await waitReady(page);
    } else {
      await page.waitForTimeout(150);
    }
    // Opening an overlay clicks the page, so it happens here and never in `checks.ts`.
    const openError =
      job.state === "base"
        ? undefined
        : await openState(page, job.state).then(
            () => undefined,
            (cause: unknown) => describe(cause),
          );
    const measure = await measurePage(page, job.theme);
    const png = await page.screenshot({ fullPage: job.state === "base", type: "png" });
    const jpeg = await page.screenshot({ type: "jpeg", quality: 40 });
    // A 1:1 crop of the topbar, so a reviewer can read the spacing and the ⌘K badge at full size.
    const headerPng =
      job.state === "base" && measure.topbar !== null
        ? await page.screenshot({
            type: "png",
            fullPage: false,
            clip: {
              x: 0,
              y: 0,
              width: job.viewport.width,
              height: Math.min(HEADER_CROP_PX, job.viewport.height),
            },
          })
        : undefined;
    await context.close();

    const file = fileName(job);
    mkdirSync(join(out, "captures"), { recursive: true });
    writeFileSync(join(out, "captures", file), png);
    if (headerPng !== undefined) {
      writeFileSync(join(out, "captures", `header__${file}`), headerPng);
    }
    const plan = {
      rubric,
      theme: job.theme,
      viewportId: job.viewport.id,
      surfaceId: job.surface.id,
      state: job.state,
      hydrated: job.surface.hydrated,
    };
    const checks: ReadonlyArray<CaptureCheck> = runCaptureChecks(
      plan,
      measure,
      log satisfies PageLog,
    ).map((entry): CaptureCheck =>
      openError !== undefined && entry.check === "overlay-in-viewport"
        ? { check: entry.check, outcome: { pass: false, detail: openError } }
        : entry,
    );
    return {
      job,
      file,
      sha256: createHash("sha256").update(png).digest("hex"),
      bytes: png.byteLength,
      thumbnail: {
        surface: job.surface.id,
        state: job.state,
        viewport: job.viewport.id,
        theme: job.theme,
        file,
        dataUri: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
      },
      checks,
    };
  });

// --- Flows -------------------------------------------------------------------------------------

interface FlowJob {
  readonly flow: RubricType["flows"][number];
  readonly surface: RubricType["surfaces"][number];
  readonly viewport: RubricType["viewports"][number];
  readonly theme: ThemeIdType;
}

const flowKey = (job: FlowJob): string =>
  `${job.surface.id}/${job.viewport.id}/${job.theme}/${job.flow.id}`;

const planFlows = (rubric: RubricType, filter: ReadonlyArray<string>): ReadonlyArray<FlowJob> =>
  rubric.flows
    .flatMap((flow) => {
      const surface = rubric.surfaces.find((entry) => entry.id === flow.surface);
      return surface === undefined
        ? []
        : flow.viewports.flatMap((viewportId) =>
            flow.themes.flatMap((theme) => {
              const viewport = rubric.viewports.find((entry) => entry.id === viewportId);
              return viewport === undefined ? [] : [{ flow, surface, viewport, theme }];
            }),
          );
    })
    .filter((job) => matchesFilter(filter, flowKey(job)));

const runFlow = (
  browser: Browser,
  target: Target,
  job: FlowJob,
): Effect.Effect<SurfaceCheckResultType, AuditError> =>
  attempt(flowKey(job), async (): Promise<SurfaceCheckResultType> => {
    const context = await newContext(browser, target, {
      surface: job.surface,
      state: "base",
      viewport: job.viewport,
      theme: job.theme,
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: target.baseUrl,
    });
    const page = await context.newPage();
    const outcome = await guarded(async () => {
      await page.goto(`${target.baseUrl}${resolvePath(job.surface.path, target)}`, {
        waitUntil: "networkidle",
        timeout: NAVIGATION_MS,
      });
      await waitReady(page);
      const outcome = await FLOW_RUNNERS[job.flow.id]({
        page,
        baseUrl: target.baseUrl,
        viewportId: job.viewport.id,
        livingDraft: target.livingDraft,
        sharedDraft: target.sharedDraft,
        touch: job.viewport.hasTouch,
      });
      if (!outcome.pass) {
        // oxlint-disable-next-line executor/no-try-catch-or-throw -- `guarded` turns this FlowAssertion into the failed outcome
        throw new FlowAssertion(outcome.detail);
      }
      return outcome.detail;
    });
    await context.close();
    return {
      surface: job.surface.id,
      state: "base",
      viewport: job.viewport.id,
      theme: job.theme,
      check: job.flow.id,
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
        const flows = planFlows(rubric, args.filter);
        if (jobs.length === 0 && flows.length === 0) {
          return yield* new AuditError({ message: "The filter matches no capture." });
        }
        const captures = yield* Effect.forEach(
          jobs,
          (job) => captureOne(browser, target, rubric, args.out, job),
          { concurrency: CONCURRENCY },
        );
        const flowResults = yield* Effect.forEach(flows, (job) => runFlow(browser, target, job), {
          concurrency: 2,
        });
        const captureResults = captures.flatMap((capture) =>
          capture.checks.map((check): SurfaceCheckResultType => ({
            surface: capture.job.surface.id,
            state: capture.job.state,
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
            state: capture.job.state,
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
          libraryCookie: server.libraryCookie,
          library: {
            video: server.library.video,
            longVideo: server.library.longVideo,
            image: server.library.image,
            zip: server.library.zip,
            pdf: server.library.pdf,
            note: server.library.note,
            site: server.library.site,
            bareSite: server.library.bareSite,
            processing: server.library.processing,
          },
          livingDraft: server.ids.livingWithGit,
          sharedDraft: server.ids.shared,
        })),
      )
    : Effect.succeed({
        baseUrl: args.baseUrl,
        cookie: args.cookie,
        emptyCookie: args.emptyCookie ?? args.cookie,
        libraryCookie: args.libraryCookie ?? args.cookie,
        library: args.library,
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
