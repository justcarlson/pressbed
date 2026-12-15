#!/usr/bin/env node
/**
 * Deterministic Safari/WebKit & Chrome/Blink browser-chrome, live theme-bleed, safe-area,
 * input/control, UI-functionality, and Effect UI purity evaluator for Pressbed.
 *
 *   node packages/evals-ui/src/standards/dev.ts --json [--candidate-dir <dir>] [--out <dir>]
 *     [--capture-screenshots <dir>]
 *
 * Prints exactly one JSON object on stdout with `standards_score` (0..100), `hard_defect_count`,
 * `tests_pass`, per-dimension breakdown (`S1`..`S8`), and hard defect ids (`HD-S1`..`HD-S8`).
 */
/* oxlint-disable typescript/no-explicit-any, executor/prefer-effect-predicate, executor/no-double-cast, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-redundant-primitive-cast, executor/no-raw-fetch -- Playwright, CDP and CLI boundary */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { DYNAMIC_SURFACES, resolvePath } from "../dynamic-ui/matrix.ts";
import type { Session, ViewportSpec } from "../dynamic-ui/matrix.ts";
import { STATIC_SCAN_FILES, scanStatic } from "../dynamic-ui/score.ts";
import { startDynamicEvalServer } from "../dynamic-ui/seed-extra.ts";
import type { DynamicEvalServer } from "../dynamic-ui/seed-extra.ts";
import { REPO_ROOT, describe as describeError, writeText } from "../files.ts";

class StandardsEvalError extends Schema.TaggedError<StandardsEvalError>()("StandardsEvalError", {
  message: Schema.String,
}) {}

const THEME_COOKIE = "tailplan_theme";
const DARK_HEX = "#09090b";
const LIGHT_HEX = "#fafafa";
const CONCURRENCY = 6;
const NAVIGATION_MS = 15_000;

const VIEWPORTS: ReadonlyArray<ViewportSpec> = [
  { id: "narrow", width: 360, height: 800, hasTouch: true, isMobile: true, platform: "iPhone" },
  {
    id: "folded-portrait",
    width: 382,
    height: 580,
    hasTouch: true,
    isMobile: true,
    platform: "iPhone",
  },
  {
    id: "folded-landscape",
    width: 594,
    height: 368,
    hasTouch: true,
    isMobile: true,
    platform: "iPhone",
  },
  { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true, platform: "iPhone" },
  { id: "tablet", width: 768, height: 1024, hasTouch: true, isMobile: false, platform: "iPad" },
  {
    id: "desktop",
    width: 1280,
    height: 800,
    hasTouch: false,
    isMobile: false,
    platform: "MacIntel",
  },
];

const HYDRATED_PAGES: ReadonlyArray<{ readonly id: string; readonly path: string }> = [
  { id: "dashboard", path: "/dashboard" },
  { id: "draft-detail", path: "/dashboard/drafts/{livingWithGit}" },
  { id: "draft-share", path: "/dashboard/drafts/{shared}/share" },
  { id: "connect", path: "/connect" },
  { id: "cli-auth", path: "/cli/auth" },
  { id: "cli-activate", path: "/cli/activate?code={pendingCode}" },
];

const ALL_PAGES: ReadonlyArray<{
  readonly id: string;
  readonly path: string;
  readonly session: Session;
  readonly hydrated: boolean;
}> = [
  ...HYDRATED_PAGES.map((p) => ({ ...p, session: "owner" as const, hydrated: true })),
  { id: "sign-in", path: "/auth/sign-in", session: "none", hydrated: false },
  { id: "home", path: "/", session: "none", hydrated: false },
  { id: "not-found", path: "/d/nonexistent-draft-404", session: "none", hydrated: false },
  { id: "reader-manage", path: "/d/{responsive}", session: "owner", hydrated: false },
  { id: "reader-view", path: "/d/{responsive}", session: "viewer", hydrated: false },
];

interface Tally {
  readonly id: string;
  passed: number;
  total: number;
  readonly samples: Array<string>;
}

const tally = (id: string): Tally => ({ id, passed: 0, total: 0, samples: [] });

const note = (t: Tally, ok: boolean, label: string): void => {
  t.total += 1;
  if (ok) t.passed += 1;
  else if (t.samples.length < 8) t.samples.push(label);
};

const round = (n: number, places = 2): number => {
  const s = 10 ** places;
  return Math.round(n * s) / s;
};

const sessionCookie = (server: DynamicEvalServer, session: Session) =>
  session === "owner"
    ? server.ownerCookie
    : session === "empty"
      ? server.emptyCookie
      : session === "viewer"
        ? server.viewerCookie
        : undefined;

const newContext = async (
  browser: Browser,
  server: DynamicEvalServer,
  viewport: ViewportSpec,
  osScheme: "light" | "dark",
  cookieTheme: "system" | "light" | "dark",
  session: Session,
): Promise<BrowserContext> => {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    hasTouch: viewport.hasTouch,
    isMobile: viewport.isMobile,
    colorScheme: osScheme,
    deviceScaleFactor: 1,
    reducedMotion: "no-preference",
  });
  context.setDefaultTimeout(6000);
  const cookie = sessionCookie(server, session);
  await context.addCookies([
    { name: THEME_COOKIE, value: cookieTheme, url: server.baseUrl },
    ...(cookie === undefined
      ? []
      : [{ name: cookie.name, value: cookie.value, url: server.baseUrl }]),
  ]);
  return context;
};

const openPage = async (
  context: BrowserContext,
  server: DynamicEvalServer,
  path: string,
  hydrated: boolean,
): Promise<Page> => {
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}${resolvePath(path, server.ids)}`, {
    waitUntil: "load",
    timeout: NAVIGATION_MS,
  });
  if (hydrated) {
    await page.waitForSelector("html.js-ready", { timeout: 4000 }).catch(() => undefined);
  }
  await page.waitForTimeout(80);
  return page;
};

const inspectChromeState = () => {
  const rgbToHex = (value: string): string | null => {
    const m = value.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\)/);
    if (m === null) return null;
    const a = m[4] === undefined ? 1 : Number(m[4]);
    if (a < 0.99) return null;
    const hex = (n: number) =>
      Math.max(0, Math.min(255, Math.round(n)))
        .toString(16)
        .padStart(2, "0");
    return `#${hex(Number(m[1]))}${hex(Number(m[2]))}${hex(Number(m[3]))}`;
  };
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(
    (el) => ({
      content: (el.getAttribute("content") ?? "").trim().toLowerCase(),
      media: el.getAttribute("media") ?? "",
    }),
  );
  const matchingThemeMetas = metas.filter(
    (m) => m.media === "" || window.matchMedia(m.media).matches,
  );
  const activeThemeColor = matchingThemeMetas.at(-1)?.content ?? null;
  const colorSchemeMeta =
    document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content.trim() ?? null;
  const viewportMeta =
    document.querySelector<HTMLMetaElement>('meta[name="viewport"]')?.content ?? "";
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const header = document.querySelector<HTMLElement>(".pb-header");
  const headerBg = header === null ? null : rgbToHex(getComputedStyle(header).backgroundColor);
  const openTopLayerPopovers = document.querySelectorAll(":popover-open").length;
  const toggleBtn = document.querySelector<HTMLElement>("[data-theme-toggle]");
  let visibleToggleIcon: "sun" | "moon" | "unknown" | null = null;
  if (toggleBtn !== null) {
    const visibleSvgs = [...toggleBtn.querySelectorAll<SVGElement>("svg")].filter((svg) => {
      const cs = getComputedStyle(svg);
      const r = svg.getBoundingClientRect();
      return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
    });
    if (visibleSvgs.length === 1) {
      const svg = visibleSvgs[0]!;
      const cls = svg.getAttribute("class") ?? "";
      const pathCount = svg.querySelectorAll("path").length;
      const hasCircle = svg.querySelector("circle") !== null;
      if (cls.includes("sun") || hasCircle || pathCount >= 4) visibleToggleIcon = "sun";
      else if (cls.includes("moon") || pathCount === 1) visibleToggleIcon = "moon";
      else visibleToggleIcon = "unknown";
    } else if (visibleSvgs.length > 1) {
      visibleToggleIcon = "unknown";
    }
  }
  return {
    dataTheme: document.documentElement.dataset["theme"] ?? null,
    colorSchemeMeta,
    rootColorScheme: rootStyle.colorScheme,
    viewportMeta,
    themeColorMetas: metas,
    activeThemeColor,
    htmlBg: rgbToHex(rootStyle.backgroundColor),
    bodyBg: rgbToHex(bodyStyle.backgroundColor),
    headerBg,
    openTopLayerPopovers,
    visibleToggleIcon,
    scrollPaddingTop: Number.parseFloat(rootStyle.scrollPaddingTop) || 0,
    scrollPaddingBottom: Number.parseFloat(rootStyle.scrollPaddingBottom) || 0,
    textSizeAdjust:
      rootStyle.getPropertyValue("-webkit-text-size-adjust") ||
      rootStyle.getPropertyValue("text-size-adjust") ||
      "",
    overflowPx: Math.max(
      0,
      document.documentElement.scrollWidth - document.documentElement.clientWidth,
      document.body.scrollWidth - document.documentElement.clientWidth,
    ),
  };
};

const inspectContrast = () => {
  const parse = (value: string): ReadonlyArray<number> | null => {
    const srgb = value.match(
      /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/,
    );
    if (srgb !== null) {
      return [
        Number(srgb[1]) * 255,
        Number(srgb[2]) * 255,
        Number(srgb[3]) * 255,
        srgb[4] === undefined ? 1 : Number(srgb[4]),
      ];
    }
    const rgb = value.match(/^rgba?\(([^)]+)\)/);
    if (rgb === null) return null;
    const parts = (rgb[1] ?? "")
      .split(/[,\s/]+/)
      .filter(Boolean)
      .map(Number);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? (parts[3] ?? 1) : 1];
  };
  const canvas = matchMedia("(prefers-color-scheme: dark)").matches
    ? [18, 18, 18]
    : [255, 255, 255];
  const backdrop = (el: Element): ReadonlyArray<number> => {
    const layers: Array<ReadonlyArray<number>> = [];
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color !== null && (color[3] ?? 1) > 0) {
        layers.push(color);
        if ((color[3] ?? 1) >= 0.99) break;
      }
    }
    let out = [...canvas];
    for (const layer of layers.reverse()) {
      const a = layer[3] ?? 1;
      out = [0, 1, 2].map((i) => (layer[i] ?? 0) * a + (out[i] ?? 0) * (1 - a));
    }
    return out;
  };
  const lum = (c: ReadonlyArray<number>): number => {
    const lin = (v: number): number => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(c[0] ?? 0) + 0.7152 * lin(c[1] ?? 0) + 0.0722 * lin(c[2] ?? 0);
  };
  let total = 0;
  let failing = 0;
  let worst = "";
  let worstRatio = Number.POSITIVE_INFINITY;
  for (const el of document.querySelectorAll("body *")) {
    if (total >= 200) break;
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "svg") continue;
    const own = [...el.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim().length > 0,
    );
    if (!own) continue;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (
      r.width < 1 ||
      r.height < 1 ||
      cs.visibility === "hidden" ||
      el.matches('[disabled], [aria-disabled="true"], .pb-sr-only') ||
      el.closest(".pb-sr-only") !== null
    ) {
      continue;
    }
    const fg = parse(cs.color);
    if (fg === null) continue;
    const bg = backdrop(el);
    const a = fg[3] ?? 1;
    const mixed = [0, 1, 2].map((i) => (fg[i] ?? 0) * a + (bg[i] ?? 0) * (1 - a));
    const l1 = lum(mixed);
    const l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const size = Number.parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    total += 1;
    if (ratio < (large ? 3 : 4.5)) {
      failing += 1;
      if (ratio < worstRatio) {
        worstRatio = ratio;
        worst = `${tag.toLowerCase()}.${String(el.className).split(/\s+/)[0] ?? ""} ${ratio.toFixed(2)}`;
      }
    }
  }
  return { total, failing, worst };
};

const pool = async (tasks: ReadonlyArray<() => Promise<void>>, size: number): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let at = next++; at < tasks.length; at = next++) {
      await tasks[at]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
};

const parseArgs = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    let candidateDir: string | undefined;
    let out: string | undefined;
    let captureScreenshots: string | undefined;
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] ?? "";
      if (arg === "--json") continue;
      if (arg === "--candidate-dir") candidateDir = resolve(argv[++i] ?? "");
      else if (arg === "--out") out = resolve(argv[++i] ?? "");
      else if (arg === "--capture-screenshots") captureScreenshots = resolve(argv[++i] ?? "");
      else return yield* new StandardsEvalError({ message: `Unknown argument: ${arg}` });
    }
    return { candidateDir, out, captureScreenshots };
  });

const program = (argv: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = Date.now();
      const args = yield* parseArgs(argv);
      const root = args.candidateDir ?? REPO_ROOT;

      const writeOut = process.stdout.write.bind(process.stdout);
      const server = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          process.stdout.write = ((chunk: string | Uint8Array) =>
            process.stderr.write(chunk)) as typeof process.stdout.write;
        }),
        () =>
          startDynamicEvalServer({ candidateDir: args.candidateDir }).pipe(
            Effect.mapError((error) => new StandardsEvalError({ message: error.message })),
          ),
        () =>
          Effect.sync(() => {
            process.stdout.write = writeOut;
          }),
      );

      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            chromium.launch({
              executablePath: process.env["PRESSBED_CHROMIUM"] ?? "/usr/bin/chromium",
              args: ["--no-sandbox"],
              headless: true,
            }),
          catch: (cause) =>
            new StandardsEvalError({ message: `chromium: ${describeError(cause)}` }),
        }),
        (b) => Effect.promise(() => b.close()),
      );

      // Dimension tallies
      const s1ColorScheme = tally("live-color-scheme-sync");
      const s1ThemeColor = tally("live-theme-color-inplace");
      const s1CanvasSync = tally("live-canvas-bg-sync");
      const s1SentinelRefresh = tally("live-edge-sentinel-refresh");
      const s1ColdSsr = tally("cold-ssr-forced-theme");

      const s2ViewportCover = tally("viewport-fit-cover-all-pages");
      const s2ColorSchemePresent = tally("color-scheme-meta-all-pages");
      const s2ThemeMatchesBg = tally("theme-color-matches-bg");
      const s2TextSizeAdjust = tally("text-size-adjust");
      const s2ScrollPadding = tally("scroll-padding");

      const s3BottomClearance = tally("bottom-pill-clearance");
      const s3HomeSafeInset = tally("home-horizontal-safe-area");
      const s3MobilePalette = tally("mobile-palette-viewport-fit");

      const s4InputFontSize = tally("ios-input-no-autozoom");
      const s4InputAppearance = tally("safari-input-appearance-none");
      const s4SearchKbdCollision = tally("search-kbd-no-overlap");

      const s5ToggleIcon = tally("theme-toggle-icon-accuracy");
      const s5MobileSearchSubmit = tally("mobile-search-submit-blur");
      const s5SkipLinkFocus = tally("skip-link-main-tabindex");
      const s5DrawerContent = tally("drawer-content-selection");
      const s5CursorAfterArchive = tally("archive-advances-cursor");
      const s5FailedRequeryRollback = tally("failed-requery-rollback");

      const s6Overflow = tally("zero-horizontal-overflow");
      const s6ViewTabsLastPad = tally("view-tabs-narrow-fit");
      const s6NoBanned640 = tally("no-banned-640px-media");

      const s7NoMutableScrollGate = tally("no-mutable-scroll-gate");
      const s7PopoverSwitchScroll = tally("popover-switch-resets-scroll-gate");
      const s7SubpathGuard = tally("browser-live-subpath-guard");

      const s8Contrast = tally("wcag-aa-contrast");
      const s8DynamicParity = tally("dynamic-ui-static-parity");

      const errors: Array<string> = [];
      const tasks: Array<() => Promise<void>> = [];
      // Cold-SSR tasks read the owner's saved theme pref (it beats the cookie, server session.ts),
      // so they run to completion BEFORE any task that toggles the theme live.
      const coldTasks: Array<() => Promise<void>> = [];

      const foldedPortrait = VIEWPORTS.find((v) => v.id === "folded-portrait")!;
      const foldedLandscape = VIEWPORTS.find((v) => v.id === "folded-landscape")!;
      const mobile = VIEWPORTS.find((v) => v.id === "mobile")!;
      const narrow = VIEWPORTS.find((v) => v.id === "narrow")!;
      const desktop = VIEWPORTS.find((v) => v.id === "desktop")!;

      // --- S1: Live Light <-> Dark Chrome Bleed WITHOUT reload across ALL hydrated pages ---
      for (const pageSpec of HYDRATED_PAGES) {
        tasks.push(async () => {
          const context = await newContext(
            browser,
            server,
            foldedPortrait,
            "light",
            "light",
            "owner",
          );
          try {
            const page = await openPage(context, server, pageSpec.path, true);
            // Verify live Safari 26/27 theme-color re-insertion & scroll stability on real pointer click
            await page.evaluate(() => {
              const w = window as any;
              w.__metaReinserted = false;
              const obs = new MutationObserver((records) => {
                for (const rec of records) {
                  for (const n of rec.addedNodes) {
                    if (n instanceof HTMLMetaElement && n.name.toLowerCase() === "theme-color") {
                      w.__metaReinserted = true;
                    }
                  }
                }
              });
              obs.observe(document.head, { childList: true });
            });

            // 1. Live toggle Light -> Dark (on OS-Light!) via real mouse click preserving scrollY
            const scrollBefore = await page.evaluate(() => {
              window.scrollTo(0, 60);
              return window.scrollY;
            });
            const box1 = await page.locator("[data-theme-toggle]").first().boundingBox();
            if (box1 !== null) {
              await page.mouse.click(box1.x + box1.width / 2, box1.y + box1.height / 2);
            } else {
              await page.locator("[data-theme-toggle]").first().click();
            }
            await page.waitForTimeout(160);
            const dark = await page.evaluate(inspectChromeState);
            const darkMetaInfo = await page.evaluate(() => ({
              reinserted: Boolean((window as any).__metaReinserted),
              scrollY: window.scrollY,
            }));

            note(
              s1ColorScheme,
              dark.colorSchemeMeta === "dark" && dark.rootColorScheme.includes("dark"),
              `${pageSpec.id} light->dark meta=${dark.colorSchemeMeta} root=${dark.rootColorScheme}`,
            );
            note(
              s1ThemeColor,
              darkMetaInfo.reinserted &&
                dark.activeThemeColor === DARK_HEX &&
                Math.abs(darkMetaInfo.scrollY - scrollBefore) <= 1,
              `${pageSpec.id} light->dark reinserted=${darkMetaInfo.reinserted} active=${dark.activeThemeColor} scroll=${scrollBefore}->${darkMetaInfo.scrollY}`,
            );
            note(
              s1CanvasSync,
              dark.htmlBg === DARK_HEX && dark.bodyBg === DARK_HEX && dark.headerBg === DARK_HEX,
              `${pageSpec.id} light->dark html=${dark.htmlBg} body=${dark.bodyBg} hdr=${dark.headerBg}`,
            );
            note(
              s1SentinelRefresh,
              dark.openTopLayerPopovers === 0,
              `${pageSpec.id} light->dark openTopLayerPopovers=${dark.openTopLayerPopovers}`,
            );
            note(
              s5ToggleIcon,
              dark.visibleToggleIcon === "sun",
              `${pageSpec.id} dark icon=${dark.visibleToggleIcon}`,
            );

            // 2. Live toggle Dark -> Light (still on OS-Light, no reload!)
            await page.evaluate(() => {
              (window as any).__metaReinserted = false;
            });
            const box2 = await page.locator("[data-theme-toggle]").first().boundingBox();
            if (box2 !== null) {
              await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2);
            } else {
              await page.locator("[data-theme-toggle]").first().click();
            }
            await page.waitForTimeout(160);
            const light = await page.evaluate(inspectChromeState);
            const lightMetaInfo = await page.evaluate(() => ({
              reinserted: Boolean((window as any).__metaReinserted),
              scrollY: window.scrollY,
            }));

            note(
              s1ColorScheme,
              light.colorSchemeMeta === "light" && light.rootColorScheme.includes("light"),
              `${pageSpec.id} dark->light meta=${light.colorSchemeMeta} root=${light.rootColorScheme}`,
            );
            note(
              s1ThemeColor,
              lightMetaInfo.reinserted &&
                light.activeThemeColor === LIGHT_HEX &&
                Math.abs(lightMetaInfo.scrollY - scrollBefore) <= 1,
              `${pageSpec.id} dark->light reinserted=${lightMetaInfo.reinserted} active=${light.activeThemeColor} scroll=${scrollBefore}->${lightMetaInfo.scrollY}`,
            );
            note(
              s1CanvasSync,
              light.htmlBg === LIGHT_HEX &&
                light.bodyBg === LIGHT_HEX &&
                light.headerBg === LIGHT_HEX,
              `${pageSpec.id} dark->light html=${light.htmlBg} body=${light.bodyBg} hdr=${light.headerBg}`,
            );
            note(
              s1SentinelRefresh,
              light.openTopLayerPopovers === 0,
              `${pageSpec.id} dark->light openTopLayerPopovers=${light.openTopLayerPopovers}`,
            );
            note(
              s5ToggleIcon,
              light.visibleToggleIcon === "moon",
              `${pageSpec.id} light icon=${light.visibleToggleIcon}`,
            );
          } finally {
            await context.close();
          }
        });
      }

      // --- S1 Cold SSR forced dark on OS-Light & forced light on OS-Dark + System icon check ---
      for (const [osScheme, cookieTheme, expectedHex, expectedMetaScheme, expectedIcon] of [
        ["light", "dark", DARK_HEX, "dark", "sun"],
        ["dark", "light", LIGHT_HEX, "light", "moon"],
        ["light", "system", LIGHT_HEX, "light dark", "moon"],
        ["dark", "system", DARK_HEX, "light dark", "sun"],
      ] as const) {
        for (const pageSpec of [
          { id: "dashboard", path: "/dashboard", session: "owner" as const, hydrated: true },
          { id: "sign-in", path: "/auth/sign-in", session: "none" as const, hydrated: false },
          { id: "connect", path: "/connect", session: "owner" as const, hydrated: true },
        ]) {
          coldTasks.push(async () => {
            // Check raw SSR HTML BEFORE JS runs (with JavaScript disabled!)
            const context = await browser.newContext({
              viewport: { width: foldedPortrait.width, height: foldedPortrait.height },
              hasTouch: true,
              isMobile: true,
              colorScheme: osScheme,
              javaScriptEnabled: false,
            });
            const cookie = sessionCookie(server, pageSpec.session);
            await context.addCookies([
              { name: THEME_COOKIE, value: cookieTheme, url: server.baseUrl },
              ...(cookie === undefined
                ? []
                : [{ name: cookie.name, value: cookie.value, url: server.baseUrl }]),
            ]);
            try {
              const page = await openPage(context, server, pageSpec.path, false);
              const s = await page.evaluate(inspectChromeState);
              const label = `ssr ${pageSpec.id} os=${osScheme} cookie=${cookieTheme}`;
              note(
                s1ColdSsr,
                s.colorSchemeMeta === expectedMetaScheme &&
                  s.activeThemeColor === expectedHex &&
                  s.htmlBg === expectedHex &&
                  s.bodyBg === expectedHex,
                `${label} metaScheme=${s.colorSchemeMeta} themeColor=${s.activeThemeColor} html=${s.htmlBg} body=${s.bodyBg}`,
              );
              if (pageSpec.hydrated) {
                note(
                  s5ToggleIcon,
                  s.visibleToggleIcon === expectedIcon,
                  `${label} icon=${s.visibleToggleIcon} want=${expectedIcon}`,
                );
              }
            } finally {
              await context.close();
            }
          });
        }
      }

      // --- S2 & S6 & S8: All pages head, viewport-fit=cover, text-size-adjust, scroll-padding, overflow, contrast ---
      for (const pageSpec of ALL_PAGES) {
        tasks.push(async () => {
          const context = await newContext(
            browser,
            server,
            foldedPortrait,
            "dark",
            "dark",
            pageSpec.session,
          );
          try {
            const page = await openPage(context, server, pageSpec.path, pageSpec.hydrated);
            const s = await page.evaluate(inspectChromeState);
            const c = await page.evaluate(inspectContrast);
            note(
              s2ViewportCover,
              s.viewportMeta.includes("viewport-fit=cover"),
              `${pageSpec.id} viewport="${s.viewportMeta}"`,
            );
            if (!pageSpec.id.startsWith("reader-")) {
              note(
                s2ColorSchemePresent,
                s.colorSchemeMeta !== null && s.colorSchemeMeta.length > 0,
                `${pageSpec.id} missing color-scheme meta`,
              );
              note(
                s2ThemeMatchesBg,
                s.activeThemeColor !== null &&
                  s.htmlBg !== null &&
                  s.activeThemeColor === s.htmlBg &&
                  s.bodyBg === s.htmlBg,
                `${pageSpec.id} meta=${s.activeThemeColor} html=${s.htmlBg} body=${s.bodyBg}`,
              );
              note(
                s2TextSizeAdjust,
                s.textSizeAdjust === "100%",
                `${pageSpec.id} textSizeAdjust="${s.textSizeAdjust}"`,
              );
            }
            if (pageSpec.hydrated) {
              note(
                s2ScrollPadding,
                s.scrollPaddingTop >= 96 && s.scrollPaddingBottom >= 64,
                `${pageSpec.id} scrollPad=${s.scrollPaddingTop}/${s.scrollPaddingBottom}`,
              );
            } else if (pageSpec.id === "reader-manage") {
              note(
                s2ScrollPadding,
                s.scrollPaddingTop >= 60 && s.scrollPaddingBottom >= 64,
                `${pageSpec.id} scrollPad=${s.scrollPaddingTop}/${s.scrollPaddingBottom}`,
              );
            }
            note(
              s6Overflow,
              s.overflowPx <= 1,
              `${pageSpec.id} folded-portrait +${s.overflowPx}px`,
            );
            note(
              s8Contrast,
              c.failing === 0,
              `${pageSpec.id} contrast ${c.failing}/${c.total} (${c.worst})`,
            );
          } finally {
            await context.close();
          }
        });
      }

      // Overflow across narrow (360), folded-landscape (594), mobile (390), tablet (768), desktop (1280)
      for (const vp of [narrow, foldedLandscape, mobile, desktop]) {
        for (const pageSpec of [
          { id: "dashboard", path: "/dashboard", session: "owner" as const, hydrated: true },
          {
            id: "draft-detail",
            path: "/dashboard/drafts/{livingWithGit}",
            session: "owner" as const,
            hydrated: true,
          },
          { id: "home", path: "/", session: "none" as const, hydrated: false },
          { id: "sign-in", path: "/auth/sign-in", session: "none" as const, hydrated: false },
        ]) {
          tasks.push(async () => {
            const context = await newContext(browser, server, vp, "dark", "dark", pageSpec.session);
            try {
              const page = await openPage(context, server, pageSpec.path, pageSpec.hydrated);
              const overflowPx = await page.evaluate(() =>
                Math.max(
                  0,
                  document.documentElement.scrollWidth - document.documentElement.clientWidth,
                  document.body.scrollWidth - document.documentElement.clientWidth,
                ),
              );
              note(s6Overflow, overflowPx <= 1, `${vp.id} ${pageSpec.id} +${overflowPx}px`);
              if (
                pageSpec.id === "dashboard" &&
                (vp.id === "narrow" || vp.id === "folded-portrait")
              ) {
                const padRight = await page.evaluate(() => {
                  const last = document.querySelector<HTMLElement>(".pb-view-tab:last-child");
                  return last === null
                    ? 99
                    : Number.parseFloat(getComputedStyle(last).paddingRight);
                });
                note(s6ViewTabsLastPad, padRight <= 1, `${vp.id} last-tab padRight=${padRight}px`);
              }
            } finally {
              await context.close();
            }
          });
        }
      }

      // --- S3: Bottom pill clearance (>= 64px) & 4-sided safe-area insets ---
      tasks.push(async () => {
        // Check sign-in (.pb-auth-page) at folded-portrait & folded-landscape
        for (const vp of [foldedPortrait, foldedLandscape]) {
          const context = await newContext(browser, server, vp, "dark", "dark", "none");
          try {
            const page = await openPage(context, server, "/auth/sign-in", false);
            const padBottom = await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>(".pb-auth-page");
              return el === null ? 0 : Number.parseFloat(getComputedStyle(el).paddingBottom) || 0;
            });
            note(s3BottomClearance, padBottom >= 63.5, `sign-in ${vp.id} padBottom=${padBottom}px`);
          } finally {
            await context.close();
          }
        }
        // Check .pb-drawer at folded-landscape (594x368) & .pb-dialog-viewport at folded-portrait (382x580)
        {
          const context = await newContext(
            browser,
            server,
            foldedLandscape,
            "dark",
            "dark",
            "owner",
          );
          try {
            const page = await openPage(context, server, "/dashboard/drafts/{livingWithGit}", true);
            await page.locator('button[aria-label^="Audit"]').first().click();
            await page.waitForSelector(".pb-drawer", { state: "visible" });
            const drawerPad = await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>(".pb-drawer");
              return el === null ? 0 : Number.parseFloat(getComputedStyle(el).paddingBottom) || 0;
            });
            note(
              s3BottomClearance,
              drawerPad >= 63.5,
              `drawer folded-landscape padBottom=${drawerPad}px`,
            );
            // Also check S5 drawer.content wrapping
            const hasDrawerBody = await page.evaluate(
              () =>
                document.querySelector(".pb-drawer [data-drawer-content], .pb-drawer-body") !==
                null,
            );
            note(s5DrawerContent, hasDrawerBody, "drawer missing drawer.content wrapper");
          } finally {
            await context.close();
          }
        }
        for (const [vpLabel, vp] of [
          ["folded-portrait", foldedPortrait],
          ["folded-landscape", foldedLandscape],
        ] as const) {
          const context = await newContext(browser, server, vp, "dark", "dark", "owner");
          try {
            const page = await openPage(context, server, "/dashboard/drafts/{shared}", true);
            await page.getByRole("button", { name: "Share", exact: true }).first().click();
            await page.waitForSelector(".pb-dialog", { state: "visible" });
            await page.waitForTimeout(80);
            const box = await page.evaluate(() => {
              const d = document.querySelector<HTMLElement>(".pb-dialog");
              if (d === null) return null;
              const r = d.getBoundingClientRect();
              return { top: r.top, clearBottom: window.innerHeight - r.bottom };
            });
            note(
              s3BottomClearance,
              box !== null && box.top >= 7.5 && box.clearBottom >= 63.5,
              `dialog ${vpLabel} box=${JSON.stringify(box)}`,
            );
          } finally {
            await context.close();
          }
        }
        // Check / home horizontal safe-area insets under CDP override (44px left, 84px right)
        {
          const context = await newContext(
            browser,
            server,
            foldedLandscape,
            "dark",
            "dark",
            "none",
          );
          try {
            const page = await openPage(context, server, "/", false);
            const cdp = await context.newCDPSession(page);
            await cdp.send("Emulation.setSafeAreaInsetsOverride", {
              insets: { top: 0, bottom: 20, left: 44, right: 84 },
            });
            await page.waitForTimeout(100);
            const homeRect = await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>(".home");
              if (el === null) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, innerWidth: window.innerWidth };
            });
            note(
              s3HomeSafeInset,
              homeRect !== null &&
                homeRect.left >= 44 &&
                homeRect.right <= homeRect.innerWidth - 84 + 0.5,
              `home safe rect=${JSON.stringify(homeRect)}`,
            );
          } finally {
            await context.close();
          }
        }
        // Check mobile command palette fills live viewport height without double bottom inset
        {
          const context = await newContext(
            browser,
            server,
            foldedPortrait,
            "dark",
            "dark",
            "owner",
          );
          try {
            const page = await openPage(context, server, "/dashboard", true);
            const cdp = await context.newCDPSession(page);
            await cdp.send("Emulation.setSafeAreaInsetsOverride", {
              insets: { top: 0, bottom: 34, left: 0, right: 0 },
            });
            await page.locator(".pb-command-trigger").first().click();
            await page.waitForSelector(".pb-palette", { state: "visible" });
            await page.waitForTimeout(120);
            const pal = await page.evaluate(() => {
              const p = document.querySelector<HTMLElement>(".pb-palette");
              const l = document.querySelector<HTMLElement>(".pb-palette-list");
              if (p === null || l === null) return null;
              return {
                height: p.getBoundingClientRect().height,
                innerHeight: window.innerHeight,
                palettePadBottom: Number.parseFloat(getComputedStyle(p).paddingBottom) || 0,
                listPadBottom: Number.parseFloat(getComputedStyle(l).paddingBottom) || 0,
              };
            });
            note(
              s3MobilePalette,
              pal !== null &&
                Math.abs(pal.height - pal.innerHeight) <= 1 &&
                pal.palettePadBottom <= 1 &&
                pal.listPadBottom >= 97,
              `mobile palette=${JSON.stringify(pal)}`,
            );
          } finally {
            await context.close();
          }
        }
      });

      // --- S4: iOS Safari Input Auto-Zoom (>=16px), appearance:none, and desktop search kbd ---
      for (const pageSpec of [
        { id: "dashboard", path: "/dashboard", session: "owner" as const, hydrated: true },
        {
          id: "draft-detail",
          path: "/dashboard/drafts/{livingWithGit}",
          session: "owner" as const,
          hydrated: true,
        },
        {
          id: "draft-share",
          path: "/dashboard/drafts/{shared}/share",
          session: "owner" as const,
          hydrated: true,
        },
        { id: "cli-auth", path: "/cli/auth", session: "owner" as const, hydrated: true },
        { id: "sign-in", path: "/auth/sign-in", session: "none" as const, hydrated: false },
      ]) {
        tasks.push(async () => {
          const context = await newContext(
            browser,
            server,
            foldedPortrait,
            "dark",
            "dark",
            pageSpec.session,
          );
          try {
            const page = await openPage(context, server, pageSpec.path, pageSpec.hydrated);
            const inputs = await page.evaluate(() => {
              return [...document.querySelectorAll<HTMLInputElement>("input.pb-input")]
                .filter((el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0 && el.type !== "hidden";
                })
                .map((el) => {
                  const cs = getComputedStyle(el);
                  return {
                    id: el.id || el.name || el.className,
                    fontSize: Number.parseFloat(cs.fontSize) || 0,
                    appearance: cs.appearance,
                  };
                });
            });
            for (const inp of inputs) {
              note(
                s4InputFontSize,
                inp.fontSize >= 16,
                `${pageSpec.id} input ${inp.id} fontSize=${inp.fontSize}px`,
              );
              note(
                s4InputAppearance,
                inp.appearance === "none",
                `${pageSpec.id} input ${inp.id} appearance=${inp.appearance}`,
              );
            }
          } finally {
            await context.close();
          }
        });
      }

      // Desktop search <kbd>/</kbd> hides when focused / typed so native cancel button never overlaps
      tasks.push(async () => {
        const context = await newContext(browser, server, desktop, "dark", "dark", "owner");
        try {
          const page = await openPage(context, server, "/dashboard", true);
          const beforeVis = await page.evaluate(() => {
            const kbd = document.querySelector<HTMLElement>(".pb-search > .pb-kbd");
            return kbd !== null && getComputedStyle(kbd).display !== "none";
          });
          await page.locator("#pb-search").click();
          await page.locator("#pb-search").fill("alpha");
          await page.waitForTimeout(80);
          const afterHidden = await page.evaluate(() => {
            const kbd = document.querySelector<HTMLElement>(".pb-search > .pb-kbd");
            return kbd === null || getComputedStyle(kbd).display === "none";
          });
          note(
            s4SearchKbdCollision,
            beforeVis && afterHidden,
            `desktop search kbd beforeVis=${beforeVis} afterHidden=${afterHidden}`,
          );
        } finally {
          await context.close();
        }
      });

      // --- S5 & S7: Interactive UI functionality (mobile search submit, skip-link, popover switch, archive cursor, failed requery rollback) ---
      tasks.push(async () => {
        // Mobile search submit flushes & blurs keyboard
        const context = await newContext(browser, server, foldedPortrait, "dark", "dark", "owner");
        try {
          const page = await openPage(context, server, "/dashboard", true);
          const search = page.locator("#pb-search");
          await search.click();
          await search.fill("alpha");
          await search.press("Enter");
          await page.waitForTimeout(250);
          const state = await page.evaluate(() => ({
            blurred: document.activeElement?.id !== "pb-search",
            url: location.search,
          }));
          note(
            s5MobileSearchSubmit,
            state.blurred && state.url.includes("q=alpha"),
            `mobile search submit=${JSON.stringify(state)}`,
          );
        } finally {
          await context.close();
        }

        // Skip-link <main id="main" tabindex="-1">
        {
          const context = await newContext(browser, server, desktop, "dark", "dark", "owner");
          try {
            const page = await openPage(context, server, "/dashboard", true);
            const mainTabindex = await page.evaluate(() =>
              document.querySelector("main#main")?.getAttribute("tabindex"),
            );
            note(s5SkipLinkFocus, mainTabindex === "-1", `main#main tabindex=${mainTabindex}`);
          } finally {
            await context.close();
          }
        }

        // Direct popover-to-popover switch resets scroll gate (Filter -> Display stays open during 250ms, closes on scroll after)
        {
          const context = await newContext(browser, server, desktop, "dark", "dark", "owner");
          try {
            const page = await openPage(context, server, "/dashboard", true);
            await page.getByRole("button", { name: "Filter", exact: true }).click();
            await page.waitForSelector(".pb-filter-panel", { state: "visible" });
            await page.waitForTimeout(300);
            // Switch directly to Display: scroll gate MUST reset so an immediate settle scroll doesn't close Display
            await page.getByRole("button", { name: "Display", exact: true }).click();
            await page.waitForSelector(".pb-display-panel", { state: "visible" });
            await page.evaluate(() => window.scrollBy({ top: 40, left: 0, behavior: "instant" }));
            await page.waitForTimeout(80);
            const stayedOpenDuringSettle = await page
              .locator(".pb-display-panel")
              .isVisible()
              .catch(() => false);
            await page.waitForTimeout(260);
            await page.evaluate(() => window.scrollBy({ top: 120, left: 0, behavior: "instant" }));
            await page.waitForTimeout(150);
            const closedAfterSettleScroll = !(await page
              .locator(".pb-display-panel")
              .isVisible()
              .catch(() => false));
            note(
              s7PopoverSwitchScroll,
              stayedOpenDuringSettle && closedAfterSettleScroll,
              `stayed=${stayedOpenDuringSettle} closed=${closedAfterSettleScroll}`,
            );
          } finally {
            await context.close();
          }
        }

        // Archiving cursor row advances cursor to next surviving row
        {
          const context = await newContext(browser, server, desktop, "dark", "dark", "owner");
          try {
            const page = await openPage(context, server, "/dashboard", true);
            await page.keyboard.press("j");
            await page.waitForTimeout(80);
            const beforeId = await page.evaluate(
              () =>
                document.querySelector(".pb-row[data-cursor]")?.getAttribute("data-draft-id") ?? "",
            );
            await page.keyboard.press("e");
            await page.waitForTimeout(150);
            const afterId = await page.evaluate(
              () =>
                document.querySelector(".pb-row[data-cursor]")?.getAttribute("data-draft-id") ?? "",
            );
            note(
              s5CursorAfterArchive,
              beforeId !== "" && afterId !== "" && afterId !== beforeId,
              `cursor before=${beforeId} after=${afterId}`,
            );
          } finally {
            await context.close();
          }
        }

        // Failed dashboard requery rolls back optimistic view tab
        {
          const context = await newContext(browser, server, desktop, "dark", "dark", "owner");
          try {
            const page = await openPage(context, server, "/dashboard", true);
            await page.route("**/dashboard?*format=json*", (route) => route.abort());
            // "Docs" exists as a view tab both before and after the merged-chrome DOM change.
            await page.locator('.pb-view-tab:has-text("Docs")').click();
            await page.waitForTimeout(250);
            const currentTab = await page.evaluate(
              () =>
                document.querySelector('.pb-view-tab[aria-current="page"]')?.textContent?.trim() ??
                "",
            );
            note(
              s5FailedRequeryRollback,
              currentTab.startsWith("All"),
              `after failed fetch active tab="${currentTab}"`,
            );
          } finally {
            await context.close();
          }
        }
      });

      const guardTasks = (
        label: string,
        list: ReadonlyArray<() => Promise<void>>,
      ): Array<() => Promise<void>> =>
        list.map((fn, index) => async () => {
          try {
            await fn();
          } catch (cause) {
            errors.push(`${label}-${index}: ${describeError(cause).split("\n")[0]}`);
          }
        });

      yield* Effect.tryPromise({
        try: async () => {
          await pool(guardTasks("cold-task", coldTasks), CONCURRENCY);
          await pool(guardTasks("task", tasks), CONCURRENCY);
        },
        catch: (cause) => new StandardsEvalError({ message: describeError(cause) }),
      });

      // --- Static source checks (S2 500 fallback, S6 640px, S7 scrollGate/subpath, S8 parity) ---
      const readSrc = (rel: string): string => {
        try {
          return readFileSync(join(root, rel), "utf8");
        } catch {
          return "";
        }
      };
      const replySrc = readSrc("packages/server/src/ui/reply.ts");
      note(
        s2ViewportCover,
        replySrc.includes("viewport-fit=cover"),
        "reply.ts 500 page missing viewport-fit=cover",
      );
      note(
        s2ColorSchemePresent,
        replySrc.includes('name="color-scheme"'),
        "reply.ts 500 page missing color-scheme meta",
      );
      note(
        s2ThemeMatchesBg,
        replySrc.includes('name="theme-color"'),
        "reply.ts 500 page missing theme-color meta",
      );

      const cssSrc = readSrc("packages/server/src/ui/css.ts");
      const tokensSrc = readSrc("packages/server/src/design-system/tokens.ts");
      note(
        s6NoBanned640,
        !/@media\s*\([^)]*\b640px\b/.test(cssSrc) && !/@media\s*\([^)]*\b640px\b/.test(tokensSrc),
        "found banned 640px media query in css.ts/tokens.ts",
      );

      const appSrc = readSrc("packages/server/src/ui/app.ts");
      note(
        s7NoMutableScrollGate,
        !/const\s+scrollGate\s*=/.test(appSrc) && !/scrollGate\.(?:openedAt|from)\s*=/.test(appSrc),
        "mutable module-level scrollGate still in app.ts",
      );

      const browserSrc = readSrc("packages/server/src/ui/browser.ts");
      note(
        s7SubpathGuard,
        /prefix\s*!==\s*""/.test(browserSrc) || /startsWith\(`\$\{prefix\}\/`\)/.test(browserSrc),
        "Browser.live at(path) lacks subpath double-prefix guard",
      );

      const staticFiles = Object.fromEntries(STATIC_SCAN_FILES.map((p) => [p, readSrc(p)]));
      const st = scanStatic(staticFiles);
      note(
        s8DynamicParity,
        st.ungatedHoverCount === 0 &&
          st.ungatedFocusWithinCount === 0 &&
          st.dvhCount === 0 &&
          st.standaloneSafeTop &&
          st.homeFocusVisible &&
          st.fixedPositionerOverrideCount === 0,
        `static parity: ${JSON.stringify(st)}`,
      );

      // Optional screenshots
      let screenshots = 0;
      if (args.captureScreenshots !== undefined) {
        const shotsDir = args.captureScreenshots;
        screenshots = yield* Effect.tryPromise({
          try: async () => {
            mkdirSync(shotsDir, { recursive: true });
            let count = 0;
            for (const vp of [foldedPortrait, foldedLandscape, mobile, desktop]) {
              for (const theme of ["dark", "light"] as const) {
                const context = await newContext(browser, server, vp, "light", theme, "owner");
                try {
                  const page = await openPage(context, server, "/dashboard", true);
                  await page.screenshot({
                    path: join(shotsDir, `${vp.id}-${theme}-dashboard.png`),
                  });
                  count += 1;
                } finally {
                  await context.close();
                }
              }
            }
            return count;
          },
          catch: (cause) => new StandardsEvalError({ message: describeError(cause) }),
        });
      }

      // Score dimensions
      const dim = (weight: number, checks: ReadonlyArray<Tally>) => {
        const parts = checks.map((c) => ({
          id: c.id,
          passed: c.passed,
          total: c.total,
          fraction: c.total === 0 ? 0 : c.passed / c.total,
          samples: c.samples,
        }));
        const mean = parts.reduce((sum, p) => sum + p.fraction, 0) / parts.length;
        return { weight, score: round(weight * mean), checks: parts };
      };

      const dimensions = {
        S1: dim(22, [s1ColorScheme, s1ThemeColor, s1CanvasSync, s1SentinelRefresh, s1ColdSsr]),
        S2: dim(14, [
          s2ViewportCover,
          s2ColorSchemePresent,
          s2ThemeMatchesBg,
          s2TextSizeAdjust,
          s2ScrollPadding,
        ]),
        S3: dim(14, [s3BottomClearance, s3HomeSafeInset, s3MobilePalette]),
        S4: dim(12, [s4InputFontSize, s4InputAppearance, s4SearchKbdCollision]),
        S5: dim(14, [
          s5ToggleIcon,
          s5MobileSearchSubmit,
          s5SkipLinkFocus,
          s5DrawerContent,
          s5CursorAfterArchive,
          s5FailedRequeryRollback,
        ]),
        S6: dim(10, [s6Overflow, s6ViewTabsLastPad, s6NoBanned640]),
        S7: dim(8, [s7NoMutableScrollGate, s7PopoverSwitchScroll, s7SubpathGuard]),
        S8: dim(6, [s8Contrast, s8DynamicParity]),
      };

      const rawScore = round(Object.values(dimensions).reduce((sum, d) => sum + d.score, 0));

      const hardDefects: Array<string> = [];
      if (s1ColorScheme.passed < s1ColorScheme.total || s1ColdSsr.passed < s1ColdSsr.total) {
        hardDefects.push("HD-S1:forced-color-scheme-desync");
      }
      if (
        s1ThemeColor.passed < s1ThemeColor.total ||
        s1CanvasSync.passed < s1CanvasSync.total ||
        s1SentinelRefresh.passed < s1SentinelRefresh.total
      ) {
        hardDefects.push("HD-S2:live-theme-bleed-not-refreshed");
      }
      if (
        s2ViewportCover.passed < s2ViewportCover.total ||
        s2ColorSchemePresent.passed < s2ColorSchemePresent.total
      ) {
        hardDefects.push("HD-S3:missing-viewport-cover-or-color-scheme");
      }
      if (s4InputFontSize.passed < s4InputFontSize.total) {
        hardDefects.push("HD-S4:ios-input-autozoom");
      }
      if (s3BottomClearance.passed < s3BottomClearance.total) {
        hardDefects.push("HD-S5:missing-safe-bottom-clearance");
      }
      if (s5ToggleIcon.passed < s5ToggleIcon.total) {
        hardDefects.push("HD-S6:wrong-theme-toggle-icon");
      }
      if (
        s7NoMutableScrollGate.passed < s7NoMutableScrollGate.total ||
        s7PopoverSwitchScroll.passed < s7PopoverSwitchScroll.total
      ) {
        hardDefects.push("HD-S7:impure-scroll-gate");
      }
      if (s6Overflow.passed < s6Overflow.total || s8Contrast.passed < s8Contrast.total) {
        hardDefects.push("HD-S8:overflow-or-contrast-failure");
      }

      const standards_score = rawScore;
      const summary = {
        standards_score,
        hard_defect_count: hardDefects.length,
        tests_pass: errors.length === 0 ? 1 : 0,
        dimensions: Object.fromEntries(Object.entries(dimensions).map(([k, v]) => [k, v.score])),
        hard_defects: hardDefects,
        details: dimensions,
        summary: {
          rawScore,
          runtimeMs: Date.now() - started,
          surfaces: DYNAMIC_SURFACES.length,
          screenshots,
          errors: errors.slice(0, 12),
        },
      };

      if (args.out !== undefined) {
        yield* writeText(
          join(args.out, "report.json"),
          `${JSON.stringify(summary, null, 2)}\n`,
        ).pipe(Effect.mapError((error) => new StandardsEvalError({ message: error.message })));
      }

      process.stdout.write(`${JSON.stringify(summary)}\n`);
    }),
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((error: StandardsEvalError) =>
        Effect.sync(() => {
          process.stderr.write(`${describeError(error)}\n`);
          process.exitCode = 1;
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
