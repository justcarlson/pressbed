/* oxlint-disable executor/no-try-catch-or-throw -- Playwright browser and local HTTP teardown boundary */
/**
 * Real-browser End-User Verification Engine runner.
 *
 * Serves bundled Pressbed specimens with real `/d/<id>` viewer chrome over local HTTP, drives both
 * Chromium and WebKit across light & dark color schemes and mobile/desktop/stream viewports,
 * decodes real rendered PNG pixels, and aggregates product-level craft scores + screenshots.
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import { uiBundlePages } from "@pressbed/core/html-validator";
import { UI_VERSION } from "@pressbed/ui/bundler";
import { lint } from "@pressbed/ui/lint";
import { findChromium } from "../artifacts-v1/audit.ts";
import { decodePng } from "./png.ts";
import { probePageInBrowser } from "./probe.ts";
import { scoreObservations } from "./score.ts";
import type { VerificationScore, ViewObservation } from "./score.ts";
import { renderEndUserSpecimenHtml } from "./specimens.ts";
import type {
  ColorMode,
  EngineName,
  SpecimenStep,
  VerificationSpecimen,
  ViewportSpec,
} from "./specimens.ts";

export interface RunVerifyOptions {
  readonly specimens: ReadonlyArray<VerificationSpecimen>;
  readonly outDir?: string | undefined;
  readonly engines?: ReadonlyArray<EngineName> | undefined;
  readonly requireWebKit?: boolean | undefined;
}

export interface RunVerifyResult {
  readonly score: VerificationScore;
  readonly viewCount: number;
  readonly screenshots: ReadonlyArray<string>;
  readonly runtimeMs: number;
}

const checkServerPreservesNewerStamp = (): boolean => {
  const sentinelCss = "/*future-v99-sentinel*/:root{--viz-future:1}";
  const futureDoc = `<!doctype html><html><head><meta name="pressbed-ui" content="1"><style id="tp-ui" data-tailplan-ui="99.0.0">${sentinelCss}</style></head><body><main><p>hi</p></main></body></html>`;
  const out = uiBundlePages([{ path: "index.html", html: futureDoc }]) as ReadonlyArray<{
    readonly html?: string;
  }>;
  return (out[0]?.html ?? "").includes("future-v99-sentinel");
};

const checkUiVersionBumped = (): boolean => {
  const [major = 0, minor = 0, patch = 0] = UI_VERSION.split(".").map(Number);
  return major > 1 || (major === 1 && (minor > 0 || patch > 0));
};

const checkLintCatchesRawBackticks = (): boolean => {
  const sample = `<!doctype html><html><head><meta name="pressbed-ui" content="1"></head><body><figure data-slot="viz"><figcaption>Palette (\`cb-safe\`)</figcaption></figure></body></html>`;
  return lint(sample).some((issue) => issue.code === "ui-raw-markdown");
};

const hasWebKit = (): boolean => existsSync(webkit.executablePath());

const launchEngine = async (engine: EngineName): Promise<Browser> =>
  engine === "webkit"
    ? await webkit.launch({ headless: true })
    : await chromium.launch({
        executablePath: findChromium(),
        args: ["--no-sandbox", "--disable-gpu"],
        headless: true,
      });

const testThemeToggle = async (page: Page): Promise<boolean> =>
  await page.evaluate(() => {
    const doc = document.documentElement;
    const beforeDark =
      doc.dataset.uiMode === "dark" ||
      (!doc.dataset.uiMode && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const btn = [
      ...document.querySelectorAll<HTMLButtonElement>("[data-deck-controls] button"),
    ].find(
      (b) =>
        /theme/iu.test(b.textContent ?? "") || /theme/iu.test(b.getAttribute("aria-label") ?? ""),
    );
    if (!btn) return false;
    btn.click();
    const afterMode = doc.dataset.uiMode || doc.style.colorScheme;
    const expected = beforeDark ? "light" : "dark";
    btn.click();
    return afterMode === expected;
  });

const captureOneView = async (
  page: Page,
  viewId: string,
  engine: EngineName,
  mode: ColorMode,
  isMobile: boolean,
  outDir: string | undefined,
  screenshots: Array<string>,
  toggleTheme: boolean,
): Promise<ViewObservation> => {
  const buf = await page.screenshot({ type: "png" });
  const png = decodePng(buf);
  if (outDir) {
    const shotPath = join(outDir, `${viewId}.png`);
    writeFileSync(shotPath, buf);
    screenshots.push(shotPath);
  }
  const probe = await page.evaluate(probePageInBrowser);
  const themeToggleOk = toggleTheme ? await testThemeToggle(page) : null;
  return { viewId, engine, mode, isMobile, probe, png, themeToggleOk };
};

const scrollStopsForActive = async (page: Page): Promise<ReadonlyArray<number>> =>
  await page.evaluate(() => {
    const slide = document.querySelector<HTMLElement>(
      '[data-slot="deck"][data-deck-ready="true"] [data-slot="slide"][data-slide-active="true"]',
    );
    const target =
      slide && getComputedStyle(slide).overflowY !== "visible"
        ? slide
        : (document.scrollingElement as HTMLElement | null);
    if (!target) return [];
    const maxScroll = Math.floor(target.scrollHeight - target.clientHeight);
    if (maxScroll <= 60) return [];
    const stops: Array<number> = [];
    if (maxScroll > target.clientHeight * 1.1) stops.push(Math.round(maxScroll / 2));
    stops.push(maxScroll);
    return stops;
  });

const setActiveScrollTop = async (page: Page, top: number): Promise<void> => {
  await page.evaluate((y) => {
    const slide = document.querySelector<HTMLElement>(
      '[data-slot="deck"][data-deck-ready="true"] [data-slot="slide"][data-slide-active="true"]',
    );
    const target =
      slide && getComputedStyle(slide).overflowY !== "visible"
        ? slide
        : (document.scrollingElement as HTMLElement | null);
    if (target) target.scrollTop = y;
  }, top);
};

const captureStep = async (
  page: Page,
  spec: VerificationSpecimen,
  step: SpecimenStep,
  engine: EngineName,
  mode: ColorMode,
  vp: ViewportSpec,
  outDir: string | undefined,
  screenshots: Array<string>,
): Promise<ReadonlyArray<ViewObservation>> => {
  if (step.slideIndex !== undefined) {
    await page.evaluate((n) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: String(n) }));
    }, step.slideIndex);
    await page.waitForTimeout(180);
  }
  const baseId = `${spec.id}__${step.id}__${engine}__${mode}__${vp.id}`;
  const out: Array<ViewObservation> = [
    await captureOneView(
      page,
      baseId,
      engine,
      mode,
      vp.isMobile,
      outDir,
      screenshots,
      Boolean(step.toggleTheme),
    ),
  ];
  const stops = await scrollStopsForActive(page);
  for (const [idx, y] of stops.entries()) {
    await setActiveScrollTop(page, y);
    await page.waitForTimeout(80);
    out.push(
      await captureOneView(
        page,
        `${baseId}__scroll${idx + 1}`,
        engine,
        mode,
        vp.isMobile,
        outDir,
        screenshots,
        false,
      ),
    );
  }
  if (stops.length > 0) await setActiveScrollTop(page, 0);
  return out;
};

const captureSpecimenContext = async (
  browser: Browser,
  baseUrl: string,
  spec: VerificationSpecimen,
  engine: EngineName,
  mode: ColorMode,
  vp: ViewportSpec,
  outDir: string | undefined,
  screenshots: Array<string>,
): Promise<ReadonlyArray<ViewObservation>> => {
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    colorScheme: mode,
    hasTouch: vp.isMobile,
    reducedMotion: "reduce",
  });
  const out: Array<ViewObservation> = [];
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/${spec.id}`, { waitUntil: "load" });
    await page.waitForTimeout(160);
    for (const step of spec.steps ?? [{ id: "main" }]) {
      out.push(...(await captureStep(page, spec, step, engine, mode, vp, outDir, screenshots)));
    }
  } finally {
    await context.close();
  }
  return out;
};

/** Run the end-user verification engine across all specimens, engines, modes, and viewports. */
export const runVerificationEngine = async (
  options: RunVerifyOptions,
): Promise<RunVerifyResult> => {
  const started = Date.now();
  const pages = new Map<string, string>();
  for (const spec of options.specimens) {
    pages.set(`/${spec.id}`, renderEndUserSpecimenHtml(spec));
  }

  const server = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    const html = pages.get(urlPath);
    if (html === undefined) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  if (options.outDir) mkdirSync(options.outDir, { recursive: true });

  const requestedEngines = new Set<EngineName>(
    options.engines ?? options.specimens.flatMap((s) => s.engines),
  );
  const browsers = new Map<EngineName, Browser>();
  const observations: ViewObservation[] = [];
  const screenshots: string[] = [];

  try {
    for (const eng of requestedEngines) {
      if (eng === "webkit" && !hasWebKit() && !options.requireWebKit) {
        continue;
      }
      browsers.set(eng, await launchEngine(eng));
    }
    for (const spec of options.specimens) {
      for (const engine of spec.engines.filter((e) => browsers.has(e))) {
        const browser = browsers.get(engine)!;
        for (const mode of spec.modes) {
          for (const vp of spec.viewports) {
            const batch = await captureSpecimenContext(
              browser,
              baseUrl,
              spec,
              engine,
              mode,
              vp,
              options.outDir,
              screenshots,
            );
            observations.push(...batch);
          }
        }
      }
    }
  } finally {
    for (const browser of browsers.values()) {
      await browser.close();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const score = scoreObservations(observations, {
    serverPreservesNewerStamp: checkServerPreservesNewerStamp(),
    uiVersionBumped: checkUiVersionBumped(),
    lintCatchesRawBackticks: checkLintCatchesRawBackticks(),
  });

  if (options.outDir) {
    const reportPath = join(options.outDir, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({ ...score, viewCount: observations.length, screenshots }, null, 2) + "\n",
    );
  }

  return { score, viewCount: observations.length, screenshots, runtimeMs: Date.now() - started };
};
