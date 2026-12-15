#!/usr/bin/env node
/**
 * The locked evaluator of the chrome hill-climb. It drives the dashboard and the media library
 * over the dev viewports in both themes, reads the chrome with `probe.ts`, runs the existing
 * deterministic checks, the end-to-end flows and the WebKit overflow check, and prints one JSON
 * object to stdout.
 *
 *   node packages/evals-ui/src/chrome-climb/dev.ts --json [--candidate-dir <dir>]
 *     [--viewports WxH,...] [--surfaces dashboard,library] [--theme light|dark|both]
 *     [--scenarios all|filter-processing,long-titles,counts,archived,deleted,empty,reader,safe-area]
 *     [--skip-webkit] [--skip-e2e]
 *
 * Any hard defect sets chrome_score to 0 and mean_first_content_y_px to 10000. The run is
 * deterministic: reduced motion, one platform string, one seeded server, no clock in the score.
 * Nothing but the JSON reaches stdout; a failed run prints its error to stderr and exits 1.
 */
/* oxlint-disable executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-unknown-error-message, executor/no-instanceof-error -- error-report boundary of the command line and the Playwright adapter */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import {
  checkSafariSafeBottom,
  checkThemeColor,
  checkTopbarLayout,
  runCaptureChecks,
} from "../checks.ts";
import type { PageLog } from "../checks.ts";
import { describe, loadRubric } from "../files.ts";
import { gotoReady, openState, waitReady } from "../flows.ts";
import { measurePage } from "../measure.ts";
import type { OverlayStateIdType, RubricType, StateIdType } from "../schema.ts";
import { newCellContext, runFlows } from "./e2e.ts";
import { factsOf } from "./probe.ts";
import { overlapsOf, parseOptions, summarize } from "./score.ts";
import type {
  CellInput,
  ControlName,
  FlowResult,
  NamedOutcome,
  Options,
  ScenarioName,
  SurfaceName,
  ThemeName,
  Viewport,
} from "./score.ts";
import { startChromeServer } from "./server.ts";
import type { ChromeServer } from "./server.ts";
import { measureWebkit } from "./webkit-overflow.ts";

export class ChromeDevError extends Schema.TaggedError<ChromeDevError>()("ChromeDevError", {
  message: Schema.String,
}) {}

const CHROMIUM = process.env["PRESSBED_CHROMIUM"] ?? "/usr/bin/chromium";
const NAVIGATION_MS = 20_000;
const CONCURRENCY = 4;

const ALL_CONTROLS: ReadonlyArray<ControlName> = [
  "search",
  "filter",
  "display",
  "layout",
  "favorites",
  "nav",
  "theme",
  "upload",
];

type SessionName = "owner" | "library" | "empty" | "stress" | "stressgrid" | "viewer";

interface Job {
  readonly key: string;
  readonly viewport: Viewport;
  readonly theme: ThemeName;
  readonly session: SessionName;
  /** The reader scenario loads the second server, where the viewer cannot publish. */
  readonly onReaderServer: boolean;
  readonly path: string;
  /** `library` means a card grid: the plumb-line checks of the list do not apply. */
  readonly surfaceId: SurfaceName;
  readonly state: StateIdType;
  readonly scored: boolean;
  readonly required: ReadonlyArray<ControlName>;
  readonly safeArea: boolean;
}

interface ScenarioDef {
  readonly label: string;
  readonly name: ScenarioName;
  readonly session: SessionName;
  readonly path: string;
  readonly surfaceId: SurfaceName;
  readonly required: ReadonlyArray<ControlName>;
}

const SCENARIO_DEFS: ReadonlyArray<ScenarioDef> = [
  {
    label: "filter-processing",
    name: "filter-processing",
    session: "library",
    path: "/dashboard?q=c",
    surfaceId: "library",
    required: ALL_CONTROLS,
  },
  {
    label: "long-titles-list",
    name: "long-titles",
    session: "stress",
    path: "/dashboard",
    surfaceId: "dashboard",
    required: ALL_CONTROLS,
  },
  {
    label: "long-titles-grid",
    name: "long-titles",
    session: "stressgrid",
    path: "/dashboard",
    surfaceId: "library",
    required: ALL_CONTROLS,
  },
  {
    label: "counts",
    name: "counts",
    session: "stress",
    path: "/dashboard?group=repo",
    surfaceId: "dashboard",
    required: ALL_CONTROLS,
  },
  {
    label: "archived",
    name: "archived",
    session: "owner",
    path: "/dashboard?view=archived",
    surfaceId: "dashboard",
    required: ALL_CONTROLS,
  },
  {
    label: "deleted",
    name: "deleted",
    session: "owner",
    path: "/dashboard?view=deleted",
    surfaceId: "dashboard",
    required: ALL_CONTROLS,
  },
  {
    label: "empty",
    name: "empty",
    session: "empty",
    path: "/dashboard",
    surfaceId: "dashboard",
    required: ["upload", "nav", "theme"],
  },
  {
    label: "reader",
    name: "reader",
    session: "viewer",
    path: "/dashboard",
    surfaceId: "dashboard",
    required: ["nav", "theme"],
  },
  {
    label: "safe-area",
    name: "safe-area",
    session: "owner",
    path: "/dashboard",
    surfaceId: "dashboard",
    required: ALL_CONTROLS,
  },
];

const OVERLAYS: Readonly<Record<SurfaceName, ReadonlyArray<OverlayStateIdType>>> = {
  dashboard: [
    "dashboard-palette-open",
    "dashboard-account-open",
    "dashboard-filter-open",
    "dashboard-display-open",
    "dashboard-row-menu-open",
  ],
  library: ["library-upload-open"],
};

const SESSION_OF_SURFACE: Readonly<Record<SurfaceName, SessionName>> = {
  dashboard: "owner",
  library: "library",
};

const jobsOf = (options: Options): ReadonlyArray<Job> => {
  const jobs: Array<Job> = [];
  const overlayTheme = options.themes[0] ?? "light";
  for (const viewport of options.viewports) {
    for (const surface of options.surfaces) {
      for (const theme of options.themes) {
        jobs.push({
          key: `${viewport.id}/${surface}/${theme}`,
          viewport,
          theme,
          session: SESSION_OF_SURFACE[surface],
          onReaderServer: false,
          path: "/dashboard",
          surfaceId: surface,
          state: "base",
          scored: true,
          required: ALL_CONTROLS,
          safeArea: false,
        });
      }
      for (const state of OVERLAYS[surface]) {
        jobs.push({
          key: `${viewport.id}/${surface}~${state}/${overlayTheme}`,
          viewport,
          theme: overlayTheme,
          session: SESSION_OF_SURFACE[surface],
          onReaderServer: false,
          path: "/dashboard",
          surfaceId: surface,
          state,
          scored: false,
          required: [],
          safeArea: false,
        });
      }
    }
    for (const def of SCENARIO_DEFS.filter((entry) => options.scenarios.includes(entry.name))) {
      jobs.push({
        key: `${viewport.id}/${def.label}/${overlayTheme}`,
        viewport,
        theme: overlayTheme,
        session: def.session,
        onReaderServer: def.name === "reader",
        path: def.path,
        surfaceId: def.surfaceId,
        state: "base",
        scored: true,
        required: def.required,
        safeArea: def.name === "safe-area",
      });
    }
  }
  return jobs;
};

const cookieOf = (server: ChromeServer, session: SessionName) => {
  const byName: Readonly<Record<SessionName, ChromeServer["ownerCookie"]>> = {
    owner: server.ownerCookie,
    library: server.libraryCookie,
    empty: server.emptyCookie,
    stress: server.stressCookie,
    stressgrid: server.stressGridCookie,
    viewer: server.viewerCookie,
  };
  return byName[session];
};

/** The notch and home bar of a phone: top and bottom in portrait, both sides in landscape. */
const insetsOf = (viewport: Viewport) =>
  viewport.width > viewport.height
    ? { top: 0, bottom: 21, left: 47, right: 47 }
    : { top: 47, bottom: 34, left: 0, right: 0 };

const watch = (page: Page): PageLog => {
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
  return log;
};

interface Outcomes {
  readonly cell: CellInput;
  readonly extraDefects: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

const runJob = async (
  browser: Browser,
  server: ChromeServer,
  rubric: RubricType,
  job: Job,
): Promise<Outcomes> => {
  const baseUrl = job.onReaderServer ? (server.readerBaseUrl ?? server.baseUrl) : server.baseUrl;
  const context = await newCellContext(browser, {
    viewport: job.viewport,
    theme: job.theme,
    baseUrl,
    cookie: cookieOf(server, job.session),
    filterCookie: cookieOf(server, job.session),
  });
  const extraDefects: Array<string> = [];
  const notes: Array<string> = [];
  try {
    const page = await context.newPage();
    const log = watch(page);
    if (job.safeArea) {
      await context
        .newCDPSession(page)
        .then((cdp) =>
          cdp.send(
            "Emulation.setSafeAreaInsetsOverride" as never,
            { insets: insetsOf(job.viewport) } as never,
          ),
        )
        .then(
          () => undefined,
          (cause: unknown) => {
            notes.push(`${job.key}: safe-area emulation failed: ${describe(cause).split("\n")[0]}`);
          },
        );
    }
    await page.goto(`${baseUrl}${job.path}`, { waitUntil: "networkidle", timeout: NAVIGATION_MS });
    await waitReady(page);
    if (job.state !== "base") {
      const opened = await openState(page, job.state as OverlayStateIdType).then(
        () => undefined,
        (cause: unknown) => describe(cause).split("\n")[0],
      );
      if (opened !== undefined) {
        extraDefects.push(`${job.key}: overlay-open: ${opened}`);
      }
    }
    const measure = await measurePage(page, job.theme);
    const facts = job.state === "base" ? await factsOf(page) : null;
    const checks: Array<NamedOutcome> = runCaptureChecks(
      {
        rubric,
        theme: job.theme,
        viewportId: job.viewport.touch ? "mobile" : "desktop",
        surfaceId: job.surfaceId,
        state: job.state,
        hydrated: true,
      },
      measure,
      log,
    ).map((entry) => ({ check: entry.check, outcome: entry.outcome }));
    // A band with no draft has no star and no layout to choose: those need an item to show.
    const required =
      facts !== null && facts.items.length === 0
        ? job.required.filter((name) => name !== "favorites")
        : job.required;
    return {
      cell: {
        key: job.key,
        viewport: job.viewport,
        facts,
        scored: job.scored,
        checks,
        overlaps:
          job.viewport.touch && job.state === "base" ? overlapsOf(measure.touchTargets) : [],
        required,
      },
      extraDefects,
      notes,
    };
  } finally {
    await context.close();
  }
};

/** Run the jobs, `CONCURRENCY` at a time. The results keep the order of the jobs. */
const pool = async <A, B>(
  items: ReadonlyArray<A>,
  run: (item: A) => Promise<B>,
): Promise<ReadonlyArray<B>> => {
  const results: Array<B> = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item !== undefined) {
        results[index] = await run(item);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return results;
};

const rootTheme = (page: Page): Promise<string> =>
  page.evaluate(() => document.documentElement.getAttribute("data-theme") ?? "");

/**
 * The live theme toggle: press it, read the page in the new theme, and put the theme back. The
 * toggle saves the theme in the account, so this runs on an account of its own.
 */
const themeBleed = async (
  browser: Browser,
  server: ChromeServer,
  rubric: RubricType,
  viewport: Viewport,
): Promise<{ readonly defects: ReadonlyArray<string>; readonly notes: ReadonlyArray<string> }> => {
  const key = `${viewport.id}/theme-bleed`;
  const context = await newCellContext(browser, {
    viewport,
    theme: "light",
    baseUrl: server.baseUrl,
    cookie: server.themeCookie,
    filterCookie: server.themeCookie,
  });
  try {
    const page = await context.newPage();
    await gotoReady(page, `${server.baseUrl}/dashboard`);
    const start = await rootTheme(page);
    const press = async (): Promise<boolean> => {
      const toggle = page.locator("[data-theme-toggle]").filter({ visible: true }).first();
      if ((await toggle.count()) === 0) {
        await page
          .locator(".pb-account-trigger")
          .filter({ visible: true })
          .first()
          .click({ timeout: 4_000 });
        await page.waitForTimeout(350);
      }
      const target = page.locator("[data-theme-toggle]").filter({ visible: true }).first();
      if ((await target.count()) === 0) {
        return false;
      }
      await target.click({ timeout: 4_000 });
      await page.waitForTimeout(400);
      return true;
    };
    let now = start;
    for (let attempt = 0; attempt < 3 && now === start; attempt += 1) {
      if (!(await press())) {
        return { defects: [], notes: [`${key}: no theme toggle to press`] };
      }
      now = await rootTheme(page);
    }
    if (now === start || (now !== "light" && now !== "dark")) {
      return {
        defects: [`${key}: theme-toggle: the toggle left data-theme at "${now}"`],
        notes: [],
      };
    }
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    const measure = await measurePage(page, now);
    const outcomes: ReadonlyArray<NamedOutcome> = [
      { check: "theme-color", outcome: checkThemeColor(measure, now) },
      { check: "safari-safe-bottom", outcome: checkSafariSafeBottom(measure, now) },
      { check: "topbar-layout", outcome: checkTopbarLayout(measure) },
    ];
    const defects = outcomes
      .filter((entry) => !entry.outcome.pass)
      .map((entry) => `${key}: ${entry.check}: ${entry.outcome.detail.slice(0, 140)}`);
    for (let attempt = 0; attempt < 3 && (await rootTheme(page)) !== start; attempt += 1) {
      await press();
    }
    void rubric;
    return { defects, notes: [] };
  } finally {
    await context.close();
  }
};

const webkitDefects = async (
  server: ChromeServer,
): Promise<{
  readonly defects: ReadonlyArray<string>;
  readonly overflow: Readonly<Record<string, number>>;
}> =>
  measureWebkit({
    baseUrl: server.baseUrl,
    sessions: { dashboard: server.ownerCookie, library: server.libraryCookie },
  }).then(
    (result) => ({
      defects: Object.entries(result.overflowByWidth)
        .filter(([, px]) => px > 0)
        .map(([width, px]) => `webkit-overflow: ${width}px wide page overflows by ${px}px`),
      overflow: result.overflowByWidth,
    }),
    (cause: unknown) => ({
      defects: [`webkit-overflow: WebKit did not run: ${describe(cause).split("\n")[0]}`],
      overflow: {},
    }),
  );

const evaluate = async (server: ChromeServer, rubric: RubricType, options: Options) => {
  const browser = await chromium.launch({
    executablePath: CHROMIUM,
    args: ["--no-sandbox"],
    headless: true,
  });
  try {
    const outcomes = await pool(jobsOf(options), (job) =>
      runJob(browser, server, rubric, job).catch((cause: unknown): Outcomes => ({
        cell: {
          key: job.key,
          viewport: job.viewport,
          facts: null,
          scored: false,
          checks: [],
          overlaps: [],
          required: [],
        },
        extraDefects: [`${job.key}: capture-failed: ${describe(cause).split("\n")[0]}`],
        notes: [],
      })),
    );
    const extraDefects = outcomes.flatMap((outcome) => outcome.extraDefects);
    const notes = outcomes.flatMap((outcome) => outcome.notes);
    for (const viewport of options.viewports) {
      const bleed = await themeBleed(browser, server, rubric, viewport).catch((cause: unknown) => ({
        defects: [`${viewport.id}/theme-bleed: capture-failed: ${describe(cause).split("\n")[0]}`],
        notes: [],
      }));
      extraDefects.push(...bleed.defects);
      notes.push(...bleed.notes);
    }
    const flows: Array<FlowResult> = [];
    if (!options.skipE2e) {
      for (const viewport of options.viewports) {
        flows.push(
          ...(await runFlows(browser, {
            viewport,
            theme: options.themes[0] ?? "light",
            baseUrl: server.baseUrl,
            cookie: server.flowsCookie,
            filterCookie: server.ownerCookie,
          })),
        );
      }
    }
    let webkit: Readonly<Record<string, number>> = {};
    if (options.skipWebkit) {
      notes.push("webkit: skipped by --skip-webkit");
    } else {
      const result = await webkitDefects(server);
      extraDefects.push(...result.defects);
      webkit = result.overflow;
    }
    const report = summarize({
      cells: outcomes.map((outcome) => outcome.cell),
      flows,
      extraDefects: [...extraDefects].sort(),
      notes: [...notes].sort(),
    });
    return {
      ...report,
      webkit_overflow_px: webkit,
      failed_flows: flows
        .filter((flow) => !flow.pass)
        .map((flow) => `${flow.viewport}/${flow.flow}: ${flow.detail}`),
    };
  } finally {
    await browser.close();
  }
};

export const program = (argv: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const options = parseOptions(argv);
      if (typeof options === "string") {
        return yield* new ChromeDevError({ message: options });
      }
      const rubric = yield* loadRubric().pipe(
        Effect.mapError((error) => new ChromeDevError({ message: error.message })),
      );
      const writeOut = process.stdout.write.bind(process.stdout);
      // The seed server announces itself on stdout; keep the JSON line alone there.
      process.stdout.write = ((chunk: string | Uint8Array) =>
        process.stderr.write(chunk)) as typeof process.stdout.write;
      const server = yield* startChromeServer({
        candidateDir: options.candidateDir,
        reader: options.scenarios.includes("reader"),
      }).pipe(Effect.mapError((error) => new ChromeDevError({ message: error.message })));
      const report = yield* Effect.tryPromise({
        try: () => evaluate(server, rubric, options),
        catch: (cause) => new ChromeDevError({ message: describe(cause) }),
      });
      process.stdout.write = writeOut;
      process.stdout.write(`${JSON.stringify(report)}\n`);
    }),
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((error: ChromeDevError) =>
        Effect.sync(() => {
          process.stderr.write(`${describe(error)}\n`);
          process.exitCode = 1;
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
