/**
 * The desktop-dark flows. Each one drives a live page and returns an `Outcome`. They are
 * deliberately forgiving about markup (they try several selectors) and strict about behavior:
 * what the person sees must happen.
 */
import type { Page } from "playwright-core";
import type { Outcome } from "./checks.ts";

const ok = (detail: string): Outcome => ({ pass: true, detail });
const fail = (detail: string): Outcome => ({ pass: false, detail });

const ROWS = '[data-draft-row], article.draft-row, [data-testid="draft-row"]';
const SEARCH =
  'input[type="search"], input[name="q"], input[placeholder*="earch" i], input[placeholder*="ilter" i], [role="searchbox"]';
const APPLY = 'button:has-text("Apply"), input[type="submit"][value*="Apply" i]';
const SETTLE_MS = 500;

const isVisible = (page: Page, selector: string): Promise<boolean> =>
  page
    .locator(selector)
    .first()
    .isVisible()
    .then(
      (visible) => visible,
      () => false,
    );

const activeIsSearch = (page: Page): Promise<boolean> =>
  page.evaluate(
    (selector) =>
      document.activeElement !== null &&
      document.activeElement.matches(selector) &&
      document.activeElement.closest('[role="dialog"], dialog') === null,
    SEARCH,
  );

/** `/` or Cmd/Ctrl+K focuses the inline filter. Typing filters visible rows, with no Apply button. */
export const flowSearch = async (page: Page): Promise<Outcome> => {
  const before = await page.locator(`${ROWS}:visible`).count();
  if (before === 0) {
    return fail("no draft rows to filter");
  }
  await page.keyboard.press("/");
  let focused = await activeIsSearch(page);
  if (!focused) {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+k");
    focused = await activeIsSearch(page);
    if (!focused && (await isVisible(page, '[role="dialog"], dialog[open]'))) {
      await page.keyboard.press("Escape");
    }
  }
  if (!focused) {
    return fail("Ctrl+K and / do not focus the search field");
  }
  await page.keyboard.type("zzzqqq-no-such-draft");
  await page.waitForTimeout(SETTLE_MS);
  if (await isVisible(page, APPLY)) {
    return fail("the filter needs an Apply button");
  }
  const after = await page.locator(`${ROWS}:visible`).count();
  return after < before
    ? ok(`rows ${before} -> ${after} with no Apply button`)
    : fail(`typing did not filter: ${before} rows -> ${after}`);
};

const TOGGLE =
  '[data-theme-toggle], [data-theme-option], button[aria-label*="theme" i], button[aria-label*="light" i], button[title*="theme" i]';

const currentTheme = (page: Page): Promise<string> =>
  page.evaluate(() => document.documentElement.getAttribute("data-theme") ?? "");

/** A click on the theme control changes `data-theme` on the root element to `light`. */
export const flowTheme = async (page: Page): Promise<Outcome> => {
  const start = await currentTheme(page);
  const toggle = page.locator(TOGGLE);
  if ((await toggle.count()) === 0) {
    return fail("no theme control found");
  }
  const explicit = page
    .locator('[data-theme-option="light"], button[aria-label*="light" i]')
    .first();
  const attempts = (await explicit.isVisible().then(
    (visible) => visible,
    () => false,
  ))
    ? [explicit]
    : [toggle.first(), toggle.first(), toggle.first()];
  for (const control of attempts) {
    await control.click({ timeout: 2000 }).then(
      () => undefined,
      () => undefined,
    );
    await page.waitForTimeout(200);
    if ((await currentTheme(page)) === "light") {
      return ok(`data-theme ${start === "" ? "(none)" : start} -> light`);
    }
  }
  return fail(`data-theme is "${await currentTheme(page)}" after the click, not "light"`);
};

const SHARE =
  '[data-row-action="share"], a.share-link, a[href$="/share"], button:has-text("Share"), a:has-text("Share")';

/** Share opens a dialog, or the share page. */
export const flowShare = async (page: Page): Promise<Outcome> => {
  const control = page.locator(SHARE).first();
  if ((await control.count()) === 0) {
    return fail("no Share control found");
  }
  const urlBefore = page.url();
  await control.click({ timeout: 3000 }).then(
    () => undefined,
    () => undefined,
  );
  await page.waitForTimeout(SETTLE_MS);
  if (await isVisible(page, '[role="dialog"], dialog[open]')) {
    return ok("a share dialog opened");
  }
  return page.url() !== urlBefore && /share/.test(page.url())
    ? ok("the share page opened")
    : fail("Share did nothing visible");
};

const DELETE =
  '[data-action="delete"], button:has-text("Delete"), a:has-text("Delete"), button:has-text("Remove")';

/**
 * Delete asks first. The flow blocks every request that is not a GET, so no draft can go, and
 * it passes only when a confirmation shows and no delete request was tried.
 */
export const flowDelete = async (page: Page): Promise<Outcome> => {
  const attempts: Array<string> = [];
  const dialogs: Array<string> = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await page.route("**/*", (route) => {
    const method = route.request().method();
    if (method === "GET" || method === "HEAD") {
      return route.continue();
    }
    attempts.push(`${method} ${new URL(route.request().url()).pathname}`);
    return route.abort();
  });
  const control = page.locator(DELETE).first();
  if ((await control.count()) === 0) {
    return fail("no Delete control found");
  }
  await control.click({ timeout: 3000 }).then(
    () => undefined,
    () => undefined,
  );
  await page.waitForTimeout(SETTLE_MS);
  const modal = await isVisible(page, '[role="dialog"], [role="alertdialog"], dialog[open]');
  if (attempts.length > 0) {
    return fail(`Delete sent ${attempts[0]} with no confirmation`);
  }
  return dialogs.length > 0 || modal
    ? ok(dialogs.length > 0 ? "a native confirm asked first" : "a confirmation dialog asked first")
    : fail("Delete showed no confirmation");
};
