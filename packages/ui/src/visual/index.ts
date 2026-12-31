/* oxlint-disable executor/no-try-catch-or-throw, executor/no-unknown-error-message -- dynamic playwright-core import, browser lifecycle, and local HTTP teardown boundary */
/**
 * Headless Chromium visual verification runner for standalone HTML pages.
 *
 * Serves the HTML over an ephemeral `127.0.0.1` HTTP server (`no-store`), renders the requested
 * `viewports x themes` matrix concurrently (up to 4 contexts), decodes real PNG pixels, probes
 * DOM geometry/contrast/craft, and returns a deterministic {@link VerificationScore}.
 *
 * `playwright-core` is imported dynamically at runtime so `@pressbed/ui` and the bundled CLI work
 * cleanly when `playwright-core` is absent.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import type { Browser } from "playwright-core";
import { decodePng } from "./png.ts";
import { probePageInBrowser } from "./probe.ts";
import { scoreObservations } from "./score.ts";
import type { VerificationScore, ViewObservation } from "./score.ts";
import { DEFAULT_VISUAL_VIEWPORTS } from "./viewports.ts";
import type { VisualViewport } from "./viewports.ts";

export {
  decodePng,
  parseCssRgb,
  pixelAt,
  rgbContrast,
  rgbDeltaE,
  rgbLuminance,
  sampleRectMedian,
  sampleRectPeakDiff,
} from "./png.ts";
export type { DecodedPng, Rgb } from "./png.ts";
export { probePageInBrowser } from "./probe.ts";
export type {
  Box,
  CollisionFinding,
  ControlProbe,
  LegendProbe,
  MarkProbe,
  PageProbeResult,
  SvgTextProbe,
  TextSpacingFinding,
} from "./probe.ts";
export { scoreObservations } from "./score.ts";
export type { Defect, ScoreExtras, VerificationScore, ViewObservation } from "./score.ts";
export {
  DEFAULT_VISUAL_VIEWPORTS,
  VisualViewportError,
  resolveVisualViewports,
  resolveVisualViewportsEffect,
} from "./viewports.ts";
export type { VisualViewport } from "./viewports.ts";

export const DEFAULT_VISUAL_THEMES = ["light", "dark"] as const;
export type VisualTheme = (typeof DEFAULT_VISUAL_THEMES)[number];

/** Raised when `playwright-core` or a Chromium executable is unavailable for visual verification. */
export class VisualUnavailableError extends Schema.TaggedError<VisualUnavailableError>()(
  "VisualUnavailableError",
  { message: Schema.String },
) {}

export interface VisualVerifyOptions {
  readonly viewports?: ReadonlyArray<VisualViewport> | undefined;
  readonly themes?: ReadonlyArray<VisualTheme> | undefined;
  readonly outDir?: string | undefined;
  readonly executablePath?: string | undefined;
  readonly concurrency?: number | undefined;
}

export interface VisualVerifyResult {
  readonly ok: boolean;
  readonly viewCount: number;
  readonly runtimeMs: number;
  readonly score: VerificationScore;
  readonly screenshots: ReadonlyArray<string>;
}

type PlaywrightModule = typeof import("playwright-core");

const DEFAULT_CONCURRENCY = 4;
const COMMON_CHROMIUM_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
] as const;

const INSTALL_HINT =
  "Install playwright-core and Chromium with `pnpm add -D playwright-core && pnpm exec playwright-core install chromium`, or set PRESSBED_CHROMIUM=/path/to/chromium.";

const detailOf = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

const isVisualUnavailable = Predicate.isTagged("VisualUnavailableError");

const loadPlaywright = async (): Promise<PlaywrightModule> => {
  try {
    return await import("playwright-core");
  } catch (primaryCause) {
    try {
      const cwdRequire = createRequire(join(process.cwd(), "package.json"));
      return cwdRequire("playwright-core") as PlaywrightModule;
    } catch {
      throw new VisualUnavailableError({
        message: `playwright-core is required for visual verification (${detailOf(primaryCause)}). ${INSTALL_HINT}`,
      });
    }
  }
};

const checkExplicitChromium = (explicitPath: string | undefined): string | undefined => {
  if (explicitPath !== undefined && explicitPath !== "") {
    if (existsSync(explicitPath)) return explicitPath;
    throw new VisualUnavailableError({
      message: `Chromium executable not found at "${explicitPath}". ${INSTALL_HINT}`,
    });
  }
  const envPath = process.env["PRESSBED_CHROMIUM"];
  if (envPath !== undefined && envPath !== "") {
    if (existsSync(envPath)) return envPath;
    throw new VisualUnavailableError({
      message: `Chromium executable set in PRESSBED_CHROMIUM not found at "${envPath}". ${INSTALL_HINT}`,
    });
  }
  return undefined;
};

const resolveChromiumPath = (pw: PlaywrightModule, explicit: string | undefined): string => {
  if (explicit !== undefined) return explicit;
  for (const candidate of COMMON_CHROMIUM_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const bundled = pw.chromium.executablePath();
    if (bundled !== "" && existsSync(bundled)) return bundled;
  } catch {
    // Fall through to the actionable error below.
  }
  throw new VisualUnavailableError({
    message: `No Chromium executable found (checked PRESSBED_CHROMIUM, ${COMMON_CHROMIUM_PATHS.join(", ")}, and Playwright's bundled browser). ${INSTALL_HINT}`,
  });
};

interface ViewJob {
  readonly index: number;
  readonly viewId: string;
  readonly viewport: VisualViewport;
  readonly theme: VisualTheme;
}

const captureView = async (
  browser: Browser,
  baseUrl: string,
  job: ViewJob,
  outDir: string | undefined,
): Promise<{
  readonly observation: ViewObservation;
  readonly screenshotPath: string | undefined;
}> => {
  const context = await browser.newContext({
    viewport: { width: job.viewport.width, height: job.viewport.height },
    colorScheme: job.theme,
    hasTouch: job.viewport.hasTouch,
    isMobile: job.viewport.isMobile,
    reducedMotion: "reduce",
    deviceScaleFactor: 1,
  });
  try {
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: "load" });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    const buf = await page.screenshot({ type: "png" });
    const png = decodePng(buf);
    let screenshotPath: string | undefined;
    if (outDir !== undefined) {
      screenshotPath = join(outDir, `${job.viewId}.png`);
      writeFileSync(screenshotPath, buf);
    }
    const probe = await page.evaluate(probePageInBrowser);
    return {
      observation: {
        viewId: job.viewId,
        engine: "chromium",
        mode: job.theme,
        isMobile: job.viewport.isMobile,
        probe,
        png,
        themeToggleOk: null,
      },
      screenshotPath,
    };
  } finally {
    await context.close();
  }
};

/**
 * Render an HTML document in headless Chromium across `viewports x themes`, score real PNG pixels
 * plus DOM geometry/contrast/craft, and optionally save screenshots and `report.json` to `outDir`.
 */
export const verifyVisualHtml = async (
  html: string,
  options?: VisualVerifyOptions,
): Promise<VisualVerifyResult> => {
  const started = Date.now();
  const viewports = options?.viewports ?? DEFAULT_VISUAL_VIEWPORTS;
  const themes = options?.themes ?? DEFAULT_VISUAL_THEMES;
  const jobs: Array<ViewJob> = [];
  for (const theme of themes) {
    for (const viewport of viewports) {
      jobs.push({
        index: jobs.length,
        viewId: `${theme}__${viewport.id}`,
        viewport,
        theme,
      });
    }
  }
  if (jobs.length === 0) {
    const score = scoreObservations([]);
    return {
      ok: score.defect_count === 0,
      viewCount: 0,
      runtimeMs: Date.now() - started,
      score,
      screenshots: [],
    };
  }

  const explicit = checkExplicitChromium(options?.executablePath);
  const pw = await loadPlaywright();
  const executablePath = resolveChromiumPath(pw, explicit);

  if (options?.outDir !== undefined) {
    mkdirSync(options.outDir, { recursive: true });
  }

  const server = createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const observations: Array<ViewObservation | undefined> = Array.from({ length: jobs.length });
  const shotPaths: Array<string | undefined> = Array.from({ length: jobs.length });
  let browser: Browser | undefined;
  try {
    try {
      browser = await pw.chromium.launch({
        executablePath,
        args: ["--no-sandbox", "--disable-gpu"],
        headless: true,
      });
    } catch (cause) {
      throw new VisualUnavailableError({
        message: `Failed to launch Chromium at "${executablePath}" (${detailOf(cause)}). ${INSTALL_HINT}`,
      });
    }
    const launched = browser;
    const workerCount = Math.min(
      Math.max(1, options?.concurrency ?? DEFAULT_CONCURRENCY),
      jobs.length,
    );
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < jobs.length) {
        const job = jobs[nextIndex];
        nextIndex += 1;
        if (job === undefined) continue;
        const captured = await captureView(launched, baseUrl, job, options?.outDir);
        observations[job.index] = captured.observation;
        shotPaths[job.index] = captured.screenshotPath;
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    if (browser !== undefined) await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const orderedObservations = observations.filter(Predicate.isNotUndefined);
  const screenshots = shotPaths.filter(Predicate.isNotUndefined);
  const score = scoreObservations(orderedObservations);
  const runtimeMs = Date.now() - started;
  const ok = score.defect_count === 0;

  if (options?.outDir !== undefined) {
    const reportPath = join(options.outDir, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify(
        { ok, viewCount: orderedObservations.length, runtimeMs, ...score, screenshots },
        null,
        2,
      ) + "\n",
    );
  }

  return { ok, viewCount: orderedObservations.length, runtimeMs, score, screenshots };
};

/** Effect wrapper around {@link verifyVisualHtml}. */
export const verifyVisualHtmlEffect = (
  html: string,
  options?: VisualVerifyOptions,
): Effect.Effect<VisualVerifyResult, VisualUnavailableError> =>
  Effect.tryPromise({
    try: () => verifyVisualHtml(html, options),
    catch: (cause) =>
      isVisualUnavailable(cause)
        ? (cause as VisualUnavailableError)
        : new VisualUnavailableError({
            message: `Visual verification failed: ${detailOf(cause)}`,
          }),
  });
