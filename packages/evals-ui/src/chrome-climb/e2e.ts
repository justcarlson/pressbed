/* oxlint-disable executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-unknown-error-message, executor/no-instanceof-error -- a Playwright adapter boundary: the driver rejects with untyped errors, and a flow stops at its first failed assertion */
/**
 * C7 of the chrome hill-climb: the end-to-end flows. Each flow starts from a fresh page of an
 * account that only the flows use, drives the chrome as a person would, and reports pass or fail.
 * The flows select by role, aria label, data attribute and the class names that both versions of
 * the dashboard share. A flow that changes the account (layout, favorite) puts it back.
 */
import type { Browser, BrowserContext, Page } from "playwright-core";
import type { Outcome } from "../checks.ts";
import { describe } from "../files.ts";
import { flowSearch, FlowAssertion, gotoReady, guarded, openState } from "../flows.ts";
import type { SessionCookie } from "../seed.ts";
import type { FlowResult, ThemeName, Viewport } from "./score.ts";

export const THEME_COOKIE = "tailplan_theme";

export interface ContextSpec {
  readonly viewport: Viewport;
  readonly theme: ThemeName;
  readonly baseUrl: string;
  readonly cookie: SessionCookie;
  /** An account whose drafts have git metadata, so the Filter panel has a choice to press. */
  readonly filterCookie: SessionCookie;
}

/** One browser context as a person's phone or desktop: same settings in every cell. */
export const newCellContext = async (
  browser: Browser,
  spec: ContextSpec,
): Promise<BrowserContext> => {
  const context = await browser.newContext({
    viewport: { width: spec.viewport.width, height: spec.viewport.height },
    hasTouch: spec.viewport.touch,
    isMobile: spec.viewport.touch,
    colorScheme: spec.theme,
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });
  // `entry.ts` reads `navigator.platform` once to pick the ⌘K or Ctrl K label.
  await context.addInitScript((platform: string) => {
    Object.defineProperty(navigator, "platform", { get: () => platform, configurable: true });
  }, "MacIntel");
  await context.addCookies([
    { name: THEME_COOKIE, value: spec.theme, url: spec.baseUrl },
    { name: spec.cookie.name, value: spec.cookie.value, url: spec.baseUrl },
  ]);
  return context;
};

const must = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new FlowAssertion(message);
  }
};

const ROWS = "[data-draft-row]";
const SEARCH = 'input[type="search"], input[name="q"], [role="searchbox"]';
const SETTLE_MS = 450;

const rowCount = (page: Page): Promise<number> => page.locator(`${ROWS}:visible`).count();

const shown = (page: Page, selector: string): Promise<boolean> =>
  page
    .locator(selector)
    .filter({ visible: true })
    .first()
    .isVisible()
    .then(
      (value) => value,
      () => false,
    );

const click = async (page: Page, selector: string, what: string): Promise<void> => {
  await page
    .locator(selector)
    .filter({ visible: true })
    .first()
    .click({ timeout: 4_000 })
    .then(
      () => undefined,
      (cause: unknown) => {
        throw new FlowAssertion(`cannot click ${what}: ${describe(cause).split("\n")[0]}`);
      },
    );
};

const openPopover = async (
  page: Page,
  name: RegExp,
  panel: string,
  what: string,
): Promise<void> => {
  await page
    .getByRole("button", { name })
    .filter({ visible: true })
    .first()
    .click({ timeout: 4_000 })
    .then(
      () => undefined,
      (cause: unknown) => {
        throw new FlowAssertion(`cannot click ${what}: ${describe(cause).split("\n")[0]}`);
      },
    );
  await page
    .locator(panel)
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 3_000 })
    .then(
      () => undefined,
      () => {
        throw new FlowAssertion(`${what} did not open its panel`);
      },
    );
  await page.waitForTimeout(250);
};

const signature = (page: Page): Promise<string> =>
  page.evaluate(
    () =>
      `${location.search}|${document.querySelectorAll("[data-draft-row]").length}|${document.querySelectorAll(".pb-chip").length}|${
        document.querySelector("[data-draft-row] a[href]")?.textContent ?? ""
      }`,
  );

const flowFilter = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    const before = await signature(page);
    await openPopover(page, /^Filter/, ".pb-filter-panel", "the Filter button");
    const choice = page
      .locator(".pb-filter-panel")
      .filter({ visible: true })
      .first()
      // A choice that is not on yet: "All tags" is on by default and changes nothing.
      .locator('button:not([aria-pressed="true"])')
      .filter({ visible: true })
      .first();
    must((await choice.count()) > 0, "the filter panel has no choice");
    await choice.click({ timeout: 4_000 });
    await page.waitForTimeout(SETTLE_MS);
    const after = await signature(page);
    must(after !== before, "choosing a filter changed nothing");
    return "a filter choice changed the list";
  });

const flowSort = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    const before = await signature(page);
    await openPopover(page, /^Display/, ".pb-display-panel", "the Display button");
    await page
      .locator(".pb-display-panel")
      .filter({ visible: true })
      .first()
      .getByRole("button", { name: "Title", exact: true })
      .click({ timeout: 4_000 })
      .then(
        () => undefined,
        () => {
          throw new FlowAssertion("the display panel has no Title sort");
        },
      );
    await page.waitForTimeout(SETTLE_MS);
    const after = await signature(page);
    must(after !== before, "sorting by Title changed nothing");
    must(new URL(page.url()).searchParams.get("sort") === "title", "the URL has no sort=title");
    return "Display > Title sorted the list";
  });

const LAYOUT_CONTROL =
  '.pb-layout button, button.pb-layout, [data-layout-toggle], button[data-action="layout"]';

const layoutState = (page: Page): Promise<string> =>
  page.evaluate(() => (document.querySelector(".pb-tile") === null ? "list" : "grid"));

const flowLayout = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    const start = await layoutState(page);
    const control = page.locator(LAYOUT_CONTROL).filter({ visible: true });
    must((await control.count()) > 0, "no layout control is visible");
    // Two segments: press the one that is not on. One cycle button: press it.
    const off = control.locator("xpath=self::*[@aria-pressed='false']");
    const target = (await off.count()) > 0 ? off.first() : control.first();
    await target.click({ timeout: 4_000 });
    await page.waitForTimeout(SETTLE_MS);
    const changed = await layoutState(page);
    must(changed !== start, `the layout stayed ${start} after the press`);
    for (let press = 0; press < 3 && (await layoutState(page)) !== start; press += 1) {
      const again = page.locator(LAYOUT_CONTROL).filter({ visible: true });
      const back = again.locator("xpath=self::*[@aria-pressed='false']");
      await ((await back.count()) > 0 ? back.first() : again.first()).click({ timeout: 4_000 });
      await page.waitForTimeout(SETTLE_MS);
    }
    return `layout ${start} -> ${changed} and back`;
  });

const pressedOf = async (page: Page, title: string): Promise<string | null> =>
  page
    .locator(ROWS)
    .filter({ visible: true, hasText: title })
    .first()
    .locator(".pb-star")
    .first()
    .getAttribute("aria-pressed", { timeout: 1_500 })
    .then(
      (value) => value,
      () => null,
    );

/** Wait until the star of a draft shows the wanted state. */
const starTurns = async (page: Page, title: string, wanted: string): Promise<boolean> => {
  for (let poll = 0; poll < 15; poll += 1) {
    if ((await pressedOf(page, title)) === wanted) {
      return true;
    }
    await page.waitForTimeout(200);
  }
  return false;
};

const flowFavorite = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    const row = page.locator(ROWS).filter({ visible: true }).first();
    must((await row.count()) > 0, "no draft row is visible");
    const title = ((await row.locator("a[href]").first().textContent()) ?? "").trim();
    const star = row.locator(".pb-star").first();
    must(await star.isVisible(), "no favorite star is visible");
    const was = (await star.getAttribute("aria-pressed")) ?? "false";
    const now = was === "true" ? "false" : "true";
    await star.click({ timeout: 4_000 });
    must(
      await starTurns(page, title, now),
      `the star did not turn ${now === "true" ? "on" : "off"}`,
    );
    if (now === "true") {
      const tab = page
        .locator('.pb-view-tab, [role="tab"]')
        .filter({ visible: true, hasText: /favorite|★/i })
        .first();
      if ((await tab.count()) > 0) {
        await tab.click({ timeout: 4_000 });
        await page.waitForTimeout(SETTLE_MS);
        must((await rowCount(page)) >= 1, "the Favorites tab shows no draft");
      } else {
        must(await shown(page, ".pb-fav"), "there is no Favorites tab or favorites band");
      }
    }
    // Put the account back: press the star that is on now, wherever the draft shows.
    const on = page.locator('.pb-star[aria-pressed="true"]').filter({ visible: true }).first();
    if (now === "true" && (await on.count()) > 0) {
      await on.click({ timeout: 4_000 });
      await page.waitForTimeout(SETTLE_MS);
    } else if (now === "false") {
      await star.click({ timeout: 4_000 });
      await page.waitForTimeout(SETTLE_MS);
    }
    return "star toggled, Favorites reachable, star restored";
  });

const flowUpload = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    await openState(page, "library-upload-open");
    await page.keyboard.press("Escape");
    return "the upload dialog opens";
  });

const flowNavigate = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    const link = 'a[href*="/connect"]';
    if (!(await shown(page, link))) {
      await click(page, ".pb-account-trigger", "the account menu");
      await page.waitForTimeout(SETTLE_MS);
    }
    await click(page, link, "the Connect link");
    await page
      .waitForURL((url) => url.pathname.includes("/connect"), { timeout: 8_000 })
      .then(
        () => undefined,
        () => {
          throw new FlowAssertion(`the Connect link led to ${new URL(page.url()).pathname}`);
        },
      );
    return "Connect opens";
  });

const flowShortcuts = (page: Page): Promise<Outcome> =>
  guarded(async () => {
    await page.keyboard.press("/");
    const focused = await page.evaluate(
      (selector) => document.activeElement?.matches(selector) === true,
      SEARCH,
    );
    must(focused, "the / key does not focus the search field");
    await page.keyboard.press("Escape");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("ControlOrMeta+k");
    await page
      .locator(".pb-palette")
      .filter({ visible: true })
      .first()
      .waitFor({ state: "visible", timeout: 3_000 })
      .then(
        () => undefined,
        () => {
          throw new FlowAssertion("Cmd or Ctrl+K does not open the command palette");
        },
      );
    return "/ focuses search and Cmd or Ctrl+K opens the palette";
  });

const FLOWS: ReadonlyArray<readonly [string, (page: Page) => Promise<Outcome>]> = [
  ["search", flowSearch],
  ["filter", flowFilter],
  ["sort", flowSort],
  ["layout", flowLayout],
  ["favorite", flowFavorite],
  ["upload", flowUpload],
  ["navigate", flowNavigate],
  ["shortcuts", flowShortcuts],
];

/** Every flow on one viewport. Each gets a fresh context, so one failure never hides the next. */
export const runFlows = async (
  browser: Browser,
  spec: ContextSpec,
): Promise<ReadonlyArray<FlowResult>> => {
  const results: Array<FlowResult> = [];
  for (const [flow, run] of FLOWS) {
    const context = await newCellContext(browser, {
      ...spec,
      cookie: flow === "filter" ? spec.filterCookie : spec.cookie,
    });
    try {
      const page = await context.newPage();
      const outcome = await gotoReady(page, `${spec.baseUrl}/dashboard`).then(
        () => run(page),
        (cause: unknown): Outcome => ({
          pass: false,
          detail: `no page: ${describe(cause).split("\n")[0]}`,
        }),
      );
      results.push({
        viewport: spec.viewport.id,
        flow,
        pass: outcome.pass,
        detail: outcome.detail,
      });
    } finally {
      await context.close();
    }
  }
  return results;
};
