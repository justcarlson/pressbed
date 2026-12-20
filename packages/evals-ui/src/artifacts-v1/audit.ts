/**
 * The 9-viewport audit of `GET /artifacts`. For each viewport and theme it loads the page in
 * headless Chromium, counts hard defects (console errors, horizontal overflow, overlapping
 * controls, a wrapped header, clipped text, small touch targets, a theme-color mismatch, a missing
 * safe-bottom padding) and runs the interaction flows. It saves one PNG per cell.
 */
/* oxlint-disable executor/no-error-constructor, executor/no-instanceof-error, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-raw-fetch, executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-redundant-primitive-cast -- browser boundary */
import { Effect, Predicate, Schema } from "effect";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import { describe, loadViewportsSync } from "../files.ts";
import type { GalleryAuditServer } from "./server.ts";

export class GalleryAuditError extends Schema.TaggedError<GalleryAuditError>()(
  "GalleryAuditError",
  { message: Schema.String },
) {}

export interface Viewport {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly touch: boolean;
  readonly isMobile: boolean;
  readonly platform: string;
}

export const VIEWPORTS: ReadonlyArray<Viewport> = loadViewportsSync().map((viewport) => ({
  id: viewport.id,
  width: viewport.width,
  height: viewport.height,
  touch: viewport.hasTouch,
  isMobile: viewport.isMobile,
  platform: viewport.platform ?? "MacIntel",
}));

export const THEMES = ["light", "dark"] as const;
export type ThemeName = (typeof THEMES)[number];

export interface Defect {
  readonly kind: string;
  readonly detail: string;
}

export interface Flow {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface Cell {
  readonly viewport: string;
  readonly theme: ThemeName;
  readonly defects: ReadonlyArray<Defect>;
  readonly flows: ReadonlyArray<Flow>;
  readonly png: string;
}

interface Measured {
  readonly defects: ReadonlyArray<Defect>;
}

/** Runs in the page. Returns the layout defects of what is on screen right now. */
const measureInPage = (args: {
  width: number;
  touch: boolean;
  label: string;
  scope: string;
}): Measured => {
  const defects: Array<Defect> = [];
  const add = (kind: string, detail: string) => defects.push({ kind, detail });
  const root = document.documentElement;
  const vw = window.innerWidth;
  const name = (el: Element): string => {
    const label = el.getAttribute("aria-label") ?? (el.textContent ?? "").trim().slice(0, 24);
    return `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0] ?? ""}[${label}]`;
  };
  const shown = (el: Element): boolean => {
    if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < vw;
  };

  if (root.scrollWidth > vw + 1) add("overflow-x", `${root.scrollWidth} > ${vw}`);
  if (document.body.scrollWidth > vw + 1)
    add("overflow-x", `body ${document.body.scrollWidth} > ${vw}`);

  // The stretched card link covers its card on purpose, and the controls above it win the click.
  // With the drawer open, only the drawer is in play: the page behind it sits under the scrim.
  const controls = [
    ...document.querySelectorAll<HTMLElement>(
      `${args.scope} :is(button, a[href], input, select, textarea, [role=button], [role=menuitem])`,
    ),
  ].filter(
    (el) =>
      shown(el) &&
      !el.closest("[inert]") &&
      el.getAttribute("tabindex") !== "-1" &&
      !el.matches(".pb-g-open"),
  );

  // What a reader can see of a control: its box cut by every clipping ancestor, such as the
  // sidebar scroller that runs under its footer.
  const seen = (el: Element): { left: number; right: number; top: number; bottom: number } => {
    const own = el.getBoundingClientRect();
    const box = { left: own.left, right: own.right, top: own.top, bottom: own.bottom };
    for (let up = el.parentElement; up !== null; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const clip = up.getBoundingClientRect();
      box.left = Math.max(box.left, clip.left);
      box.right = Math.min(box.right, clip.right);
      box.top = Math.max(box.top, clip.top);
      box.bottom = Math.min(box.bottom, clip.bottom);
    }
    return box;
  };

  // Overlap: two controls that cross, where neither holds the other.
  for (let a = 0; a < controls.length; a += 1) {
    for (let b = a + 1; b < controls.length; b += 1) {
      const first = controls[a];
      const second = controls[b];
      if (first === undefined || second === undefined) continue;
      if (first.contains(second) || second.contains(first)) continue;
      const r1 = seen(first);
      const r2 = seen(second);
      const w = Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left);
      const h = Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top);
      if (w > 2 && h > 2)
        add("overlap", `${name(first)} x ${name(second)} (${Math.round(w)}x${Math.round(h)})`);
    }
  }

  // Touch targets: 44px on a phone, a tablet and any touch device.
  if (args.width <= 1024 || args.touch) {
    for (const el of controls) {
      if (el.closest(".pb-g-attn-links")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 43.5 || rect.height < 43.5) {
        add("touch-target", `${name(el)} ${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
    }
  }

  // Clipped pills and text: a child that leaves its box, or a box that scrolls.
  const watched = document.querySelectorAll<HTMLElement>(
    ".pb-g-owner, .pb-g-owner *, .pb-g-s-foot, .pb-g-s-foot *, .pb-g-seg-btn, .pb-g-new, .pb-g-tab, .pb-g-top, .pb-g-top *, .pb-g-attn, .pb-g-attn *",
  );
  for (const el of watched) {
    if (!shown(el)) continue;
    const rect = el.getBoundingClientRect();
    const scroller = el.parentElement?.closest(".pb-g-tabs") ?? null;
    if (scroller === null && (rect.right > vw + 0.5 || rect.left < -0.5)) {
      add(
        "clipped",
        `${name(el)} leaves the viewport (${Math.round(rect.left)}..${Math.round(rect.right)})`,
      );
    }
    const style = getComputedStyle(el);
    const clips = style.overflowX !== "visible" && style.textOverflow !== "ellipsis";
    if (
      clips &&
      el.scrollWidth > el.clientWidth + 1 &&
      el.children.length === 0 &&
      !el.matches(".pb-g-tabs")
    ) {
      add("clipped", `${name(el)} scrolls ${el.scrollWidth} > ${el.clientWidth}`);
    }
    for (const child of el.children) {
      if (!shown(child)) continue;
      const box = child.getBoundingClientRect();
      if (clips && (box.right > rect.right + 1 || box.left < rect.left - 1)) {
        add("clipped", `${name(child)} leaves ${name(el)}`);
      }
    }
  }

  // The header holds one row down to 761px; below that the search drops to its own row.
  const top = document.querySelector<HTMLElement>(".pb-g-top");
  if (top !== null && shown(top)) {
    const kids = [...top.children].filter((child) => shown(child)) as Array<HTMLElement>;
    const row =
      args.width > 760 ? kids : kids.filter((child) => !child.matches(".pb-g-search, form"));
    const tops = row.map((child) => child.getBoundingClientRect().top);
    const bottoms = row.map((child) => child.getBoundingClientRect().bottom);
    if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 12) {
      add(
        "header-wrap",
        `top edges differ by ${Math.round(Math.max(...tops) - Math.min(...tops))}px`,
      );
    }
    if (args.width > 760 && top.getBoundingClientRect().height > 80) {
      add("header-wrap", `header is ${Math.round(top.getBoundingClientRect().height)}px tall`);
    }
    if (bottoms.length === 0) add("header-wrap", "the header is empty");
  }

  // theme-color matches the page background.
  const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  const meta =
    metas.find((item) => (item.media ?? "").includes(dark ? "dark" : "light")) ?? metas[0];
  const paint = (value: string): string => {
    const probe = document.createElement("i");
    probe.style.color = value;
    document.body.appendChild(probe);
    const out = getComputedStyle(probe).color;
    probe.remove();
    return out;
  };
  const background = getComputedStyle(root).backgroundColor;
  if (meta === undefined) add("theme-color", "no theme-color meta");
  else if (paint(meta.content) !== background) {
    add("theme-color", `${meta.content} paints ${paint(meta.content)}, html is ${background}`);
  }
  if (document.querySelectorAll('meta[name="theme-color"]').length < 1)
    add("theme-color", "missing");

  // Safe-bottom: the main column keeps 64px plus the inset under its last row.
  const main = document.querySelector<HTMLElement>(".pb-g-main");
  if (main === null) add("safe-bottom", "no .pb-g-main");
  else if (Number.parseFloat(getComputedStyle(main).paddingBottom) < 63.5) {
    add("safe-bottom", `padding-bottom ${getComputedStyle(main).paddingBottom}`);
  }

  // Explicit cuts.
  if (document.querySelector("footer.status, .status"))
    add("cut", "a bottom status footer is back");
  if (document.querySelector("pattern")) add("cut", "a blueprint pattern is back");

  return { defects };
};

const settle = async (page: Page): Promise<void> => {
  await page.waitForSelector("#pb-app .pb-g-shell", { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(250);
};

const flow = async (
  flows: Array<Flow>,
  name: string,
  run: () => Promise<string>,
): Promise<void> => {
  try {
    flows.push({ name, ok: true, detail: await run() });
  } catch (cause) {
    flows.push({ name, ok: false, detail: describe(cause).split("\n").slice(0, 6).join(" | ") });
  }
};

/** Open the library drawer when the sidebar is off canvas. */
const openDrawer = async (page: Page, width: number): Promise<void> => {
  if (width > 1024) return;
  await page.getByRole("button", { name: "Open library" }).click();
  await page.waitForSelector(".pb-g-side.is-open");
  await page.waitForTimeout(350);
};

const closeDrawer = async (page: Page, width: number): Promise<void> => {
  if (width > 1024) return;
  await page.locator(".pb-g-s-close").click();
  await page.waitForTimeout(350);
};

const runFlows = async (page: Page, viewport: Viewport): Promise<ReadonlyArray<Flow>> => {
  const flows: Array<Flow> = [];
  const home = page.url();
  const run = (name: string, body: () => Promise<string>) =>
    flow(flows, name, async () => {
      await page.goto(home, { waitUntil: "load" });
      await settle(page);
      return body();
    });
  const wide = viewport.width > 1024;
  const cards = ".pb-g-card";

  await run("hydrates", async () => {
    await page.getByRole("button", { name: "List view" }).click();
    await page.waitForFunction(
      () => document.querySelector('[aria-label="List view"][aria-pressed="true"]') !== null,
      undefined,
      { timeout: 5000 },
    );
    await page.getByRole("button", { name: "Grid view" }).click();
    return "the layout toggle responds";
  });

  await run("grid-list-toggle", async () => {
    const before = await page.locator(cards).count();
    await page.getByRole("button", { name: "List view" }).click();
    await page.waitForTimeout(150);
    const list = await page.locator(cards).count();
    await page.getByRole("button", { name: "Grid view" }).click();
    await page.waitForTimeout(150);
    const after = await page.locator(cards).count();
    if (before !== list || before !== after) throw new Error(`cards ${before}/${list}/${after}`);
    return `${before} cards in both layouts`;
  });

  await run("search-slash", async () => {
    await page.locator("body").click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("/");
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    if (focused !== "Search artifacts") throw new Error(`focus is ${String(focused)}`);
    await page.keyboard.type("launch review");
    await page.waitForTimeout(200);
    const n = await page.locator(cards).count();
    if (n !== 1) throw new Error(`${n} cards match`);
    await page.locator('input[aria-label="Search artifacts"]').fill("");
    await page.waitForTimeout(150);
    return "/ focuses the search and it narrows to one card";
  });

  await run("type-tab", async () => {
    const all = await page.locator(cards).count();
    await page
      .locator(".pb-g-tabs button", { hasText: /^sheet/i })
      .first()
      .click();
    await page.waitForTimeout(150);
    const sheets = await page.locator(cards).count();
    await page.locator(".pb-g-tabs button", { hasText: /^All/ }).first().click();
    await page.waitForTimeout(150);
    if (sheets < 1 || sheets >= all) throw new Error(`${sheets} of ${all}`);
    return `${sheets} sheets of ${all}`;
  });

  await run("sidebar-and-folder", async () => {
    await openDrawer(page, viewport.width);
    await page.locator(".pb-g-side").getByText("Plans", { exact: false }).first().click();
    await page.waitForTimeout(250);
    if (!wide) {
      await page.waitForTimeout(250);
    }
    const crumb = (await page.locator('[aria-label="Breadcrumb"]').innerText()).replaceAll(
      "\n",
      " ",
    );
    if (!/Plans/.test(crumb)) throw new Error(`breadcrumb is ${crumb}`);
    const n = await page.locator(cards).count();
    if (n !== 3) throw new Error(`${n} cards in Plans`);
    return `breadcrumb "${crumb}" with ${n} cards`;
  });

  await run("overflow-menu", async () => {
    if (wide) {
      const acts = page.locator(".pb-g-acts").first();
      const before = await acts.evaluate((el) => getComputedStyle(el).visibility);
      if (before !== "hidden") throw new Error(`the card actions show at rest (${before})`);
      await page.locator(cards).first().hover();
      await page.waitForTimeout(250);
      const after = await acts.evaluate((el) => getComputedStyle(el).visibility);
      if (after !== "visible") throw new Error(`the card actions stay hidden on hover (${after})`);
      await page.getByRole("button", { name: "File in folder" }).first().click();
      await page.getByRole("dialog").waitFor({ timeout: 4000 });
      await page.keyboard.press("Escape");
      return "hover reveals File in folder and Archive; the folder dialog opens";
    }
    await page.getByRole("button", { name: "More actions" }).first().click();
    await page.waitForTimeout(200);
    const items = await page.locator('[role="menuitem"]').count();
    if (items < 1) throw new Error("no menu items");
    await page.keyboard.press("Escape");
    return `${items} menu items`;
  });

  await run("new-dialog", async () => {
    if ((await page.locator(".pb-g-side.is-open").count()) > 0) {
      await closeDrawer(page, viewport.width);
    }
    await page.getByRole("button", { name: "New artifact" }).click({ force: true });
    await page.getByRole("dialog").waitFor({ timeout: 4000 });
    const fits = await page.getByRole("dialog").evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.left >= -0.5 &&
        rect.right <= window.innerWidth + 0.5 &&
        rect.top >= -0.5 &&
        rect.bottom <= window.innerHeight + 0.5
      );
    });
    await page.keyboard.press("Escape");
    if (!fits) throw new Error("the dialog leaves the viewport");
    return "opens inside the viewport";
  });

  await run("attention-row", async () => {
    const text = await page.getByRole("region", { name: "Needs attention" }).innerText();
    if (!/1 with the agent/.test(text)) throw new Error(`row says "${text.replaceAll("\n", " ")}"`);
    const style = await page.getByRole("region", { name: "Needs attention" }).evaluate((el) => {
      const css = getComputedStyle(el);
      return {
        min: el.getBoundingClientRect().height,
        bg: css.backgroundColor,
        border: css.borderBottomWidth,
      };
    });
    if (style.min < 43.5) throw new Error(`row is ${style.min}px tall`);
    return "one thread waits, 44px hairline row";
  });

  return flows;
};

const CHROMIUM_NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];

/**
 * The browser to launch: `PRESSBED_CHROMIUM`, else the first of the usual names on `PATH` (a GitHub
 * `ubuntu-24.04` runner ships `google-chrome`), else `/usr/bin/chromium`.
 */
export const findChromium = (): string => {
  const configured = process.env["PRESSBED_CHROMIUM"];
  if (configured !== undefined && configured !== "") return configured;
  for (const name of CHROMIUM_NAMES) {
    const found = spawnSync("which", [name], { encoding: "utf8" });
    const path = found.status === 0 ? found.stdout.trim() : "";
    if (path !== "") return path;
  }
  return "/usr/bin/chromium";
};

const AUDIT_CONCURRENCY = 4;

export interface AuditOptions {
  readonly server: GalleryAuditServer;
  readonly outDir: string;
  readonly filter: string | undefined;
  readonly concurrency?: number | undefined;
}

const runAuditCell = async (
  browser: Browser,
  options: AuditOptions,
  viewport: Viewport,
  theme: ThemeName,
  id: string,
): Promise<Cell> => {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    colorScheme: theme,
    hasTouch: viewport.touch,
    isMobile: viewport.isMobile,
    deviceScaleFactor: 1,
  });
  try {
    await context.addInitScript((platform: string) => {
      Object.defineProperty(navigator, "platform", {
        get: () => platform,
        configurable: true,
      });
    }, viewport.platform);
    const url = new URL(options.server.baseUrl);
    await context.addCookies([
      {
        name: options.server.cookie.name,
        value: options.server.cookie.value,
        domain: url.hostname,
        path: "/",
      },
      { name: "tailplan_theme", value: theme, domain: url.hostname, path: "/" },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const problems: Array<Defect> = [];
    page.on("console", (message) => {
      if (message.type() === "error")
        problems.push({ kind: "console", detail: message.text().slice(0, 200) });
    });
    page.on("pageerror", (error) =>
      problems.push({ kind: "page-error", detail: error.message.slice(0, 200) }),
    );
    page.on("requestfailed", (request) =>
      problems.push({ kind: "request-failed", detail: request.url().slice(0, 160) }),
    );
    await page.goto(`${options.server.baseUrl}/artifacts`, { waitUntil: "load" });
    await settle(page);
    const args = { width: viewport.width, touch: viewport.touch, label: id, scope: "body" };
    const main = await page.evaluate(measureInPage, args);
    const defects: Array<Defect> = [...problems, ...main.defects];
    await page.screenshot({ path: join(options.outDir, `${id}.png`) });
    if (viewport.width <= 1024) {
      await openDrawer(page, viewport.width);
      const drawer = await page.evaluate(measureInPage, { ...args, scope: ".pb-g-side" });
      defects.push(
        ...drawer.defects.map((d) => ({ kind: d.kind, detail: `[drawer] ${d.detail}` })),
      );
      await page.screenshot({ path: join(options.outDir, `${id}-drawer.png`) });
      await closeDrawer(page, viewport.width);
    }
    const flows = await runFlows(page, viewport);
    for (const item of flows) {
      if (!item.ok) defects.push({ kind: "flow", detail: `${item.name}: ${item.detail}` });
    }
    defects.push(...problems);
    return {
      viewport: viewport.id,
      theme,
      defects: dedupe(defects),
      flows,
      png: `${id}.png`,
    };
  } finally {
    await context.close();
  }
};

export const runGalleryAudit = (
  options: AuditOptions,
): Effect.Effect<ReadonlyArray<Cell>, GalleryAuditError> =>
  Effect.tryPromise({
    try: async (): Promise<ReadonlyArray<Cell>> => {
      mkdirSync(options.outDir, { recursive: true });
      const jobs: Array<{
        readonly viewport: Viewport;
        readonly theme: ThemeName;
        readonly id: string;
      }> = [];
      for (const viewport of VIEWPORTS) {
        for (const theme of THEMES) {
          const id = `${viewport.id}-${theme}`;
          if (options.filter !== undefined && !id.includes(options.filter)) continue;
          jobs.push({ viewport, theme, id });
        }
      }
      if (jobs.length === 0) return [];
      const browser = await chromium.launch({
        executablePath: findChromium(),
        args: ["--no-sandbox"],
      });
      const results: Array<Cell | undefined> = Array.from({ length: jobs.length });
      let nextIndex = 0;
      const workerCount = Math.min(
        Math.max(1, options.concurrency ?? AUDIT_CONCURRENCY),
        jobs.length,
      );
      try {
        const worker = async (): Promise<void> => {
          while (nextIndex < jobs.length) {
            const index = nextIndex;
            nextIndex += 1;
            const job = jobs[index];
            if (job !== undefined) {
              results[index] = await runAuditCell(
                browser,
                options,
                job.viewport,
                job.theme,
                job.id,
              );
            }
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } finally {
        await browser.close();
      }
      return results.filter(Predicate.isNotUndefined);
    },
    catch: (cause) => new GalleryAuditError({ message: describe(cause) }),
  });

const dedupe = (defects: ReadonlyArray<Defect>): ReadonlyArray<Defect> => {
  const seen = new Set<string>();
  return defects.filter((defect) => {
    const key = `${defect.kind}|${defect.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
