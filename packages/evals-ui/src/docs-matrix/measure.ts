/**
 * Measure each published-document fixture in headless Chromium across the canonical viewports and
 * themes. Each fixture is loaded with `setContent`, so no server is needed; HTTP(S) requests are
 * aborted and failed requests fail the console-clean check.
 */
import { Effect, Schema } from "effect";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { findChromium } from "../artifacts-v1/audit.ts";
import { describe, loadViewportsSync } from "../files.ts";
import type { CanonicalViewportType, ThemeIdType } from "../schema.ts";
import { runDocChecks, summarizeDocResults } from "./checks.ts";
import type { DocPageLog, DocPageMeasure } from "./checks.ts";
import { loadBaselineDocFixtures } from "./fixtures.ts";
import { decodeDocAuditReport } from "./schema.ts";
import type { DocCheckResultType, DocAuditReportType, DocFixtureType } from "./schema.ts";

export class DocsMatrixError extends Schema.TaggedError<DocsMatrixError>()("DocsMatrixError", {
  message: Schema.String,
}) {}

const CONCURRENCY = 4;
const THEMES: ReadonlyArray<ThemeIdType> = ["light", "dark"];

/** Runs in the page. Keep it free of any outside reference and of imports. */
const collect = (): DocPageMeasure => {
  const effectiveOpacity = (el: Element): number => {
    let opacity = 1;
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      const value = Number.parseFloat(getComputedStyle(node).opacity);
      if (Number.isFinite(value)) {
        opacity *= Math.min(1, Math.max(0, value));
      }
      if (opacity <= 0) {
        return 0;
      }
    }
    return opacity;
  };
  const isClippedHidden = (el: Element): boolean => {
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.clipPath === "inset(50%)") {
        return true;
      }
      if (style.overflow === "hidden") {
        const rect = node.getBoundingClientRect();
        if (rect.width <= 1 && rect.height <= 1) {
          return true;
        }
      }
    }
    return false;
  };
  const visible = (el: Element): boolean => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      effectiveOpacity(el) > 0 &&
      rect.width >= 2 &&
      rect.height >= 2 &&
      !isClippedHidden(el)
    );
  };
  const label = (el: Element): string =>
    (el.getAttribute("aria-label") ?? el.textContent ?? el.getAttribute("name") ?? el.tagName)
      .replace(/\s+/g, " ")
      .trim();
  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = 1;
  probeCanvas.height = 1;
  const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });
  const channels = (color: string): [number, number, number, number] => {
    const match = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?/.exec(
      color,
    );
    if (match !== null) {
      const alpha =
        match[4] === undefined
          ? 1
          : match[4].endsWith("%")
            ? Number.parseFloat(match[4]) / 100
            : Number(match[4]);
      return [Number(match[1]), Number(match[2]), Number(match[3]), alpha];
    }
    if (probeCtx === null || color === "" || color === "transparent") {
      return [0, 0, 0, 0];
    }
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = "rgba(0, 0, 0, 0)";
    probeCtx.fillStyle = color;
    probeCtx.fillRect(0, 0, 1, 1);
    const data = probeCtx.getImageData(0, 0, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
  };
  const toRgbString = (color: [number, number, number, number]): string =>
    color[3] >= 0.999
      ? `rgb(${Math.round(color[0])}, ${Math.round(color[1])}, ${Math.round(color[2])})`
      : `rgba(${Math.round(color[0])}, ${Math.round(color[1])}, ${Math.round(color[2])}, ${
          Math.round(color[3] * 1000) / 1000
        })`;
  const over = (
    top: [number, number, number, number],
    bottom: [number, number, number, number],
  ): [number, number, number, number] => {
    const outA = top[3] + bottom[3] * (1 - top[3]);
    if (outA <= 0) {
      return [0, 0, 0, 0];
    }
    return [
      (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / outA,
      (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / outA,
      (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / outA,
      outA,
    ];
  };
  const compositedColors = (
    el: Element,
    rawFg: [number, number, number, number],
  ): { readonly fg: string; readonly bg: string } | null => {
    const chain: Array<Element> = [];
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.backgroundImage !== "none") {
        return null;
      }
      chain.push(node);
    }
    let fgLayer: [number, number, number, number] = rawFg;
    let bgLayer: [number, number, number, number] = [0, 0, 0, 0];
    for (const node of chain) {
      const style = getComputedStyle(node);
      const nodeBg = channels(style.backgroundColor);
      const rawOpacity = Number.parseFloat(style.opacity);
      const op = Number.isFinite(rawOpacity) ? Math.min(1, Math.max(0, rawOpacity)) : 1;
      fgLayer = over(fgLayer, nodeBg);
      bgLayer = over(bgLayer, nodeBg);
      fgLayer = [fgLayer[0], fgLayer[1], fgLayer[2], fgLayer[3] * op];
      bgLayer = [bgLayer[0], bgLayer[1], bgLayer[2], bgLayer[3] * op];
    }
    const white: [number, number, number, number] = [255, 255, 255, 1];
    return {
      fg: toRgbString(over(fgLayer, white)),
      bg: toRgbString(over(bgLayer, white)),
    };
  };

  const contrast: Array<DocPageMeasure["contrast"][number]> = [];
  const seen = new Set<string>();
  const textWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (
    let node = textWalker.nextNode();
    node !== null && contrast.length < 400;
    node = textWalker.nextNode()
  ) {
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    const el = node.parentElement;
    if (text === "" || el === null) {
      continue;
    }
    if (el.closest("script, style, noscript, template, option, [hidden]") !== null) {
      continue;
    }
    if (!visible(el)) {
      continue;
    }
    const style = getComputedStyle(el);
    const colors = compositedColors(el, channels(style.color));
    if (colors === null) {
      continue;
    }
    const fontPx = Number.parseFloat(style.fontSize) || 14;
    const bold = Number.parseInt(style.fontWeight, 10) >= 700 || style.fontWeight === "bold";
    const key = `${colors.fg}|${colors.bg}|${fontPx}|${bold}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    contrast.push({ text, fg: colors.fg, bg: colors.bg, fontPx, bold });
  }

  const isInlineProseLink = (el: Element): boolean => {
    if (
      el.tagName !== "A" ||
      getComputedStyle(el).display !== "inline" ||
      el.closest("nav") !== null
    ) {
      return false;
    }
    const block =
      el.closest(".table-cell-value") ?? el.closest("p, li, dd, td, th, blockquote, figcaption");
    if (block === null) {
      return false;
    }
    const blockWalker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let outsideText = "";
    for (let node = blockWalker.nextNode(); node !== null; node = blockWalker.nextNode()) {
      const parent = node.parentElement;
      if (parent === null || parent.closest("a") !== null) {
        continue;
      }
      if (
        parent.closest(".table-cell-label, [aria-hidden='true'], [hidden]") !== null ||
        !visible(parent)
      ) {
        continue;
      }
      outsideText += node.textContent ?? "";
    }
    return outsideText.replace(/\s+/g, "").length > 0;
  };

  const targetSelector = 'a[href], button, summary, input, select, textarea, [role="button"]';
  const touchTargets = [...document.querySelectorAll(targetSelector)]
    .filter((el) => visible(el) && !isInlineProseLink(el))
    .map((el) => {
      const rect = el.getBoundingClientRect();
      return { label: label(el), width: rect.width, height: rect.height };
    });

  const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
  const themeMeta =
    metas.find((meta) => {
      const content = (meta.getAttribute("content") ?? "").trim();
      if (content === "") {
        return false;
      }
      const media = (meta.getAttribute("media") ?? "").trim();
      return media === "" || window.matchMedia(media).matches;
    }) ?? null;

  const htmlBackground = toRgbString(
    channels(getComputedStyle(document.documentElement).backgroundColor),
  );
  const bodyBackground = toRgbString(channels(getComputedStyle(document.body).backgroundColor));

  const bottomPadding = (el: Element | null): number =>
    el === null ? 0 : Number.parseFloat(getComputedStyle(el).paddingBottom) || 0;
  let safeBottomPx = bottomPadding(document.body);
  for (const main of document.querySelectorAll('main, [role="main"]')) {
    safeBottomPx = Math.max(safeBottomPx, bottomPadding(main));
  }

  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    clientWidth: document.documentElement.clientWidth,
    htmlBackground,
    bodyBackground,
    themeColorMeta: themeMeta?.getAttribute("content") ?? null,
    safeBottomPx,
    contrast,
    touchTargets,
    platform: navigator.platform,
  };
};

export const measureDocPage = (page: Page): Promise<DocPageMeasure> => page.evaluate(collect);

export interface DocsMatrixOptions {
  readonly fixtures?: ReadonlyArray<DocFixtureType> | undefined;
  readonly viewports?: ReadonlyArray<CanonicalViewportType> | undefined;
  readonly themes?: ReadonlyArray<ThemeIdType> | undefined;
  readonly filter?: string | undefined;
  readonly concurrency?: number | undefined;
  readonly runId?: string | undefined;
  readonly generatedAt?: string | undefined;
  /** Optional directory where per-cell JPEG thumbnails are written for the grayscale contact sheet. */
  readonly screenshotDir?: string | undefined;
}

/** Deterministic thumbnail filename for one matrix cell. */
export const docMatrixThumbName = (fixture: string, viewport: string, theme: string): string =>
  `${fixture}__${viewport}__${theme}.jpg`;

interface DocsJob {
  readonly fixture: DocFixtureType;
  readonly viewport: CanonicalViewportType;
  readonly theme: ThemeIdType;
}

const cellKey = (job: DocsJob): string =>
  `${job.fixture.id}/${job.fixture.pack}/${job.fixture.archetype}/${job.fixture.kind}/${job.viewport.id}/${job.theme}`;

const matchesFilter = (filter: string | undefined, key: string): boolean => {
  if (filter === undefined || filter.trim() === "") {
    return true;
  }
  const parts = filter
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return parts.length === 0 || parts.some((part) => key.includes(part));
};

const planJobs = (
  fixtures: ReadonlyArray<DocFixtureType>,
  options: DocsMatrixOptions,
): ReadonlyArray<DocsJob> => {
  const viewports = options.viewports ?? loadViewportsSync();
  const themes = options.themes ?? THEMES;
  const jobs: Array<DocsJob> = [];
  for (const fixture of fixtures) {
    for (const viewport of viewports) {
      for (const theme of themes) {
        const job: DocsJob = { fixture, viewport, theme };
        if (matchesFilter(options.filter, cellKey(job))) {
          jobs.push(job);
        }
      }
    }
  }
  return jobs;
};

const attempt = <A>(labelText: string, run: () => Promise<A>): Effect.Effect<A, DocsMatrixError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new DocsMatrixError({ message: `${labelText}: ${describe(cause)}` }),
  });

interface ContextGroup {
  readonly viewport: CanonicalViewportType;
  readonly theme: ThemeIdType;
  readonly jobs: Array<{ readonly index: number; readonly job: DocsJob }>;
}

const groupByContext = (jobs: ReadonlyArray<DocsJob>): ReadonlyArray<ContextGroup> => {
  const groups = new Map<string, ContextGroup>();
  for (let index = 0; index < jobs.length; index += 1) {
    const job = jobs[index];
    if (job === undefined) continue;
    const key = `${job.viewport.id}|${job.theme}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.jobs.push({ index, job });
    } else {
      groups.set(key, {
        viewport: job.viewport,
        theme: job.theme,
        jobs: [{ index, job }],
      });
    }
  }
  return [...groups.values()];
};

const runJobInContext = (
  context: BrowserContext,
  index: number,
  job: DocsJob,
  screenshotDir?: string | undefined,
): Effect.Effect<
  { readonly index: number; readonly results: ReadonlyArray<DocCheckResultType> },
  DocsMatrixError
> => {
  const cell = `${job.fixture.id}/${job.viewport.id}/${job.theme}`;
  return Effect.acquireUseRelease(
    attempt(`${cell}: new page`, () => context.newPage()),
    (page) =>
      Effect.gen(function* () {
        const log: {
          consoleErrors: Array<string>;
          pageErrors: Array<string>;
          requestErrors: Array<string>;
        } = { consoleErrors: [], pageErrors: [], requestErrors: [] };
        page.on("console", (message) => {
          if (message.type() === "error") {
            log.consoleErrors.push(message.text());
          }
        });
        page.on("pageerror", (problem) => {
          log.pageErrors.push(describe(problem));
        });
        page.on("requestfailed", (request) => {
          log.requestErrors.push(`${request.url()} ${request.failure()?.errorText ?? ""}`.trim());
        });
        yield* attempt(`${cell}: set content`, () =>
          page.setContent(job.fixture.html, { waitUntil: "load" }),
        );
        yield* attempt(`${cell}: fonts`, () =>
          page.evaluate(() => document.fonts.ready.then(() => undefined)),
        );
        const measure = yield* attempt(`${cell}: measure`, () => measureDocPage(page));
        if (screenshotDir !== undefined) {
          const thumbPath = join(
            screenshotDir,
            docMatrixThumbName(job.fixture.id, job.viewport.id, job.theme),
          );
          yield* attempt(`${cell}: screenshot`, () =>
            page.screenshot({ path: thumbPath, type: "jpeg", quality: 65 }),
          );
        }
        const pageLog: DocPageLog = log;
        return {
          index,
          results: runDocChecks(
            {
              fixture: job.fixture.id,
              pack: job.fixture.pack,
              archetype: job.fixture.archetype,
              viewport: job.viewport,
              theme: job.theme,
            },
            measure,
            pageLog,
          ),
        };
      }),
    (page) => Effect.promise(() => page.close()).pipe(Effect.catchCause(() => Effect.void)),
  );
};

const runContextGroup = (
  browser: Browser,
  group: ContextGroup,
  screenshotDir?: string | undefined,
): Effect.Effect<
  ReadonlyArray<{ readonly index: number; readonly results: ReadonlyArray<DocCheckResultType> }>,
  DocsMatrixError
> => {
  const label = `${group.viewport.id}/${group.theme}`;
  return Effect.acquireUseRelease(
    attempt(`${label}: new context`, async () => {
      const context = await browser.newContext({
        viewport: { width: group.viewport.width, height: group.viewport.height },
        hasTouch: group.viewport.hasTouch,
        isMobile: group.viewport.isMobile,
        colorScheme: group.theme,
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
      });
      await context.addInitScript((platform: string) => {
        Object.defineProperty(navigator, "platform", {
          get: () => platform,
          configurable: true,
        });
      }, group.viewport.platform ?? "MacIntel");
      await context.route("**/*", (route) => {
        const url = route.request().url();
        return url.startsWith("http://") || url.startsWith("https://")
          ? route.abort()
          : route.continue();
      });
      return context;
    }),
    (context) =>
      Effect.forEach(group.jobs, ({ index, job }) =>
        runJobInContext(context, index, job, screenshotDir),
      ),
    (context) => Effect.promise(() => context.close()).pipe(Effect.catchCause(() => Effect.void)),
  );
};

const uniqueBy = <A, B>(items: ReadonlyArray<A>, key: (item: A) => B): Array<A> => {
  const seen = new Set<B>();
  const result: Array<A> = [];
  for (const item of items) {
    const value = key(item);
    if (!seen.has(value)) {
      seen.add(value);
      result.push(item);
    }
  }
  return result;
};

export const runDocsMatrix = (
  options: DocsMatrixOptions = {},
): Effect.Effect<DocAuditReportType, DocsMatrixError> =>
  Effect.gen(function* () {
    const fixtures =
      options.fixtures !== undefined
        ? options.fixtures
        : yield* loadBaselineDocFixtures().pipe(
            Effect.mapError((cause) => new DocsMatrixError({ message: describe(cause) })),
          );
    const jobs = planJobs(fixtures, options);
    if (jobs.length === 0) {
      return yield* new DocsMatrixError({ message: "The filter matches no document matrix cell." });
    }
    if (options.screenshotDir !== undefined) {
      mkdirSync(options.screenshotDir, { recursive: true });
    }
    const groups = groupByContext(jobs);
    const results = yield* Effect.acquireUseRelease(
      attempt("launch chromium", () =>
        chromium.launch({
          executablePath: findChromium(),
          args: ["--no-sandbox"],
          headless: true,
        }),
      ),
      (browser) =>
        Effect.forEach(groups, (group) => runContextGroup(browser, group, options.screenshotDir), {
          concurrency: options.concurrency ?? CONCURRENCY,
        }).pipe(
          Effect.map((grouped) => {
            const ordered: Array<ReadonlyArray<DocCheckResultType>> = Array.from({
              length: jobs.length,
            });
            for (const entries of grouped) {
              for (const entry of entries) {
                ordered[entry.index] = entry.results;
              }
            }
            return ordered.flat();
          }),
        ),
      (browser) => Effect.promise(() => browser.close()).pipe(Effect.catchCause(() => Effect.void)),
    );
    const report = {
      runId: options.runId ?? `docs-matrix-${Date.now()}`,
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      fixtures: uniqueBy(jobs, (job) => job.fixture.id).map((job) => job.fixture.id),
      viewports: uniqueBy(jobs, (job) => job.viewport.id).map((job) => job.viewport.id),
      themes: uniqueBy(jobs, (job) => job.theme).map((job) => job.theme),
      results,
      summary: summarizeDocResults(results),
    };
    return yield* decodeDocAuditReport(report).pipe(
      Effect.mapError(
        (cause) => new DocsMatrixError({ message: `Invalid report: ${describe(cause)}` }),
      ),
    );
  });
