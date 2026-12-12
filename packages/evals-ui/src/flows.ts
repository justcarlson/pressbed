/* oxlint-disable executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-unknown-error-message, executor/no-switch-statement -- a Playwright adapter boundary: the driver rejects with untyped errors, and a flow stops at its first failed assertion by throwing a FlowAssertion that `guarded` turns into an Outcome */
/**
 * The browser flows. Each one drives a live page and returns an `Outcome`. The four v1 flows are
 * deliberately forgiving about markup (they try several selectors); the v2 flows are strict about
 * behavior: what the person sees must happen, and a click must do what a person's click does.
 *
 * `openState` also lives here: opening an overlay mutates the page, so `checks.ts` stays pure and
 * `captureOne` calls `openState` before it measures.
 */
import type { Page } from "playwright-core";
import type { Outcome } from "./checks.ts";
import { describe } from "./files.ts";
import type { FlowIdType, OverlayStateIdType } from "./schema.ts";

export const HYDRATE_MS = 4_000;
export const NAVIGATION_MS = 20_000;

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

// --- v2: context, assertions, hydration ---------------------------------------------------------

export interface FlowContext {
  readonly page: Page;
  readonly baseUrl: string;
  readonly viewportId: string;
  readonly livingDraft: string;
  readonly sharedDraft: string;
  readonly touch: boolean;
}

/** A failed expectation. It reads as a plain detail, not as "flow threw". */
export class FlowAssertion extends Error {
  override readonly name = "FlowAssertion";
}

const must = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new FlowAssertion(message);
  }
};

/**
 * Run independent sections one after another, and report every failed one. Each section starts
 * from a fresh navigation, so one broken step does not hide the next. Only an assertion is
 * collected; any other throw stops the flow.
 */
export const sections = async (
  parts: ReadonlyArray<readonly [name: string, run: () => Promise<void>]>,
): Promise<void> => {
  const problems: Array<string> = [];
  for (const [, run] of parts) {
    await run().catch((cause: unknown) => {
      if (cause instanceof FlowAssertion) {
        problems.push(cause.message);
        return;
      }
      throw cause;
    });
  }
  must(problems.length === 0, problems.join("; "));
};

/** Run a flow body. An assertion becomes a failed outcome; any other throw says the flow threw. */
export const guarded = async (body: () => Promise<string>): Promise<Outcome> =>
  body().then(
    (detail) => ok(detail),
    (cause: unknown) =>
      fail(cause instanceof FlowAssertion ? cause.message : `flow threw: ${describe(cause)}`),
  );

/** Wait until the page hydrated. It fails hard: `entry.ts` adds `js-ready` before it hydrates. */
export const waitReady = async (page: Page): Promise<void> => {
  await page.waitForSelector("html.js-ready", { state: "attached", timeout: HYDRATE_MS }).then(
    () => undefined,
    () => {
      throw new FlowAssertion(`html.js-ready never appeared on ${pathOf(page)}`);
    },
  );
  await page.waitForTimeout(250);
};

export const gotoReady = async (page: Page, url: string): Promise<void> => {
  await page.goto(url, { waitUntil: "networkidle", timeout: NAVIGATION_MS });
  await waitReady(page);
};

const pathOf = (page: Page): string => {
  const url = new URL(page.url());
  return `${url.pathname}${url.search}`;
};

/** The first element that matches and shows. Many popups sit in the DOM hidden. */
const shown = (page: Page, selector: string) =>
  page.locator(selector).filter({ visible: true }).first();

const visible = (page: Page, selector: string): Promise<boolean> =>
  shown(page, selector)
    .isVisible()
    .then(
      (value) => value,
      () => false,
    );

const SETTLE = 350;

const waitVisible = async (page: Page, selector: string, what: string): Promise<void> => {
  await shown(page, selector)
    .waitFor({ state: "visible", timeout: 3_000 })
    .then(
      () => undefined,
      () => {
        throw new FlowAssertion(`${what} did not open`);
      },
    );
  await page.waitForTimeout(SETTLE);
};

const waitGone = async (page: Page, selector: string, what: string): Promise<void> => {
  await shown(page, selector)
    .waitFor({ state: "hidden", timeout: 2_000 })
    .then(
      () => undefined,
      () => {
        throw new FlowAssertion(`${what} did not close`);
      },
    );
};

const clickIt = async (page: Page, target: ReturnType<Page["locator"]>, what: string) => {
  await target
    .first()
    .click({ timeout: 4_000 })
    .then(
      () => undefined,
      (cause: unknown) => {
        throw new FlowAssertion(`cannot click ${what}: ${describe(cause).split("\n")[0]}`);
      },
    );
};

/** Block every request that is not a GET or HEAD, and report what was tried. */
export const blockWrites = async (page: Page): Promise<Array<string>> => {
  const attempts: Array<string> = [];
  await page.route("**/*", (route) => {
    const method = route.request().method();
    if (method === "GET" || method === "HEAD") {
      return route.continue();
    }
    attempts.push(`${method} ${new URL(route.request().url()).pathname}`);
    return route.abort();
  });
  return attempts;
};

const draftUrl = (ctx: FlowContext): string => `${ctx.baseUrl}/dashboard/drafts/${ctx.livingDraft}`;

// --- v2: open states ----------------------------------------------------------------------------

const PALETTE = ".pb-palette";
const ACCOUNT = ".pb-account-panel";
const FILTER_PANEL = ".pb-filter-panel";
const DISPLAY_PANEL = ".pb-display-panel";
const MENU = ".pb-menu";
const SHARE_DIALOG = ".pb-share-dialog";
const UPLOAD_DIALOG = '[role="dialog"]';
const DRAWER = ".pb-drawer-popup, .pb-drawer";
const ALERT = '[role="alertdialog"]';
const SELECT_POPUP = ".pb-select-popup";
const COMBO_POPUP = ".pb-combobox-popup";

const filterButton = (page: Page) => page.getByRole("button", { name: /^Filter/ });
const displayButton = (page: Page) => page.getByRole("button", { name: /^Display/ });
const shareButton = (page: Page) =>
  page.locator(".pb-detail-actions").getByRole("button", { name: /^Share/ });
const moreButton = (page: Page) =>
  page.locator('.pb-detail-actions button[aria-label="More actions"]');
const auditButton = (page: Page) => page.locator('button[aria-label^="Audit v"]');
const deleteButton = (page: Page) => page.locator('[data-action="delete"]');
const paletteTrigger = (page: Page) => page.locator(".pb-command-trigger");

const openDelete = async (page: Page): Promise<void> => {
  if (!(await visible(page, '[data-action="delete"]'))) {
    await clickIt(page, moreButton(page), "the More actions button");
    await waitVisible(page, MENU, "the More menu");
  }
  await clickIt(page, deleteButton(page), "the Delete control");
  await waitVisible(page, ALERT, "the Delete dialog");
};

/**
 * Open one overlay state on a page that already shows its surface. The measure that follows sees
 * the open popup. It throws a `FlowAssertion` when the overlay does not open.
 */
export const openState = async (page: Page, state: OverlayStateIdType): Promise<void> => {
  switch (state) {
    case "dashboard-palette-open":
      await clickIt(page, paletteTrigger(page), "the command palette trigger");
      return waitVisible(page, PALETTE, "the command palette");
    case "dashboard-account-open":
      await clickIt(page, page.locator(".pb-account-trigger"), "the account menu trigger");
      return waitVisible(page, ACCOUNT, "the account menu");
    case "dashboard-filter-open":
      await clickIt(page, filterButton(page), "the Filter button");
      return waitVisible(page, FILTER_PANEL, "the filter panel");
    case "dashboard-display-open":
      await clickIt(page, displayButton(page), "the Display button");
      return waitVisible(page, DISPLAY_PANEL, "the display panel");
    case "dashboard-row-menu-open":
      await clickIt(page, page.locator('[data-row-action="more"]'), "a row More button");
      return waitVisible(page, MENU, "the row menu");
    case "detail-share-modal-open":
      await clickIt(page, shareButton(page), "the Share button");
      return waitVisible(page, SHARE_DIALOG, "the share dialog");
    case "detail-audit-drawer-open":
      await clickIt(page, auditButton(page), "the Audit button");
      return waitVisible(page, DRAWER, "the audit drawer");
    case "detail-delete-dialog-open":
      return openDelete(page);
    case "detail-more-menu-open":
      await clickIt(page, moreButton(page), "the More actions button");
      return waitVisible(page, MENU, "the More menu");
    case "share-page-select-open":
      await clickIt(
        page,
        page.locator(".pb-share-access-row .pb-select-trigger"),
        "the access select",
      );
      return waitVisible(page, SELECT_POPUP, "the access select");
    case "library-upload-open":
      await clickIt(page, page.locator('[data-action="upload"]').first(), "the Upload button");
      return waitVisible(page, UPLOAD_DIALOG, "the upload dialog");
  }
};

// --- v2: flow-share-page-nav --------------------------------------------------------------------

const unescapeHtml = (text: string): string =>
  text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/** The owner's Share href, read from the closed `<tailplan-bar>` template in the `/d/<ref>` HTML. */
const shareHref = async (ctx: FlowContext): Promise<string> => {
  const response = await ctx.page.context().request.get(`${ctx.baseUrl}/d/${ctx.sharedDraft}`);
  must(response.ok(), `GET /d/${ctx.sharedDraft} answered ${response.status()}`);
  const html = await response.text();
  const found = /href="([^"]*\/dashboard\/drafts\/[^"]+\/share\?return=[^"]*)"/.exec(html);
  must(found !== null, "the /d page has no Share link in the draft bar");
  return new URL(unescapeHtml(found?.[1] ?? ""), ctx.baseUrl).toString();
};

const HELD_MS = 80;

/** A click with a held button, so pointerdown and click are two events a person would cause. */
const heldClick = async (
  page: Page,
  target: ReturnType<Page["locator"]>,
  landed: (url: URL) => boolean,
  what: string,
): Promise<void> => {
  await target
    .first()
    .click({ delay: HELD_MS, timeout: 4_000 })
    .then(
      () => undefined,
      (cause: unknown) => {
        throw new FlowAssertion(`cannot click ${what}: ${describe(cause).split("\n")[0]}`);
      },
    );
  await page
    .waitForURL((url) => landed(url), { timeout: 5_000 })
    .then(
      () => undefined,
      () => {
        throw new FlowAssertion(`${what} did not land where it should: now on ${pathOf(page)}`);
      },
    );
  if (!new URL(page.url()).pathname.startsWith("/d/")) {
    await waitReady(page);
  }
};

export const flowSharePageNav = (ctx: FlowContext): Promise<Outcome> =>
  guarded(async () => {
    const { page } = ctx;
    const url = await shareHref(ctx);
    const share = new URL(url);
    const draftId = share.pathname.split("/")[3] ?? "";
    const back = async () => {
      await gotoReady(page, url);
      must(
        new URL(page.url()).pathname === share.pathname,
        `the share URL redirected to ${pathOf(page)}`,
      );
    };
    const via = (
      name: string,
      target: () => ReturnType<Page["locator"]>,
      landed: (next: URL) => boolean,
    ): readonly [string, () => Promise<void>] => [
      name,
      async () => {
        await back();
        await heldClick(page, target(), landed, name);
      },
    ];
    await sections([
      [
        "margin and Escape",
        async () => {
          await back();
          await page.mouse.click(4, 4);
          await page.waitForTimeout(SETTLE);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(SETTLE);
          must(
            new URL(page.url()).pathname === share.pathname,
            `a click outside the card or Escape left the share page for ${pathOf(page)}`,
          );
        },
      ],
      via(
        "the Connect nav link",
        () => page.locator(".pb-subnav a", { hasText: "Connect" }),
        (next) => next.pathname === "/connect",
      ),
      via(
        "the API keys nav link",
        () => page.locator(".pb-subnav a", { hasText: "API keys" }),
        (next) => next.pathname === "/cli/auth",
      ),
      // Below 480 px the stylesheet hides the third crumb on purpose.
      // The rule is a width rule, so it holds on every viewport, including the Duo screens.
      ...((ctx.page.viewportSize()?.width ?? Number.POSITIVE_INFINITY) < 480
        ? []
        : [
            via(
              // Pressbed > Drafts > <title> > Share: the third crumb is the draft title.
              "the breadcrumb draft title",
              () => page.locator("nav.pb-breadcrumb li:nth-child(3) a"),
              (next) => next.pathname === `/dashboard/drafts/${draftId}`,
            ),
          ]),
      via(
        "Done",
        () => page.getByRole("link", { name: "Done" }),
        (next) => next.pathname === `/d/${ctx.sharedDraft}`,
      ),
    ]);
    return "Esc and outside clicks stay put; Connect, API keys, breadcrumb and Done all land";
  });

// --- v2: flow-share-modal-nested ----------------------------------------------------------------

/** A point outside the popup but inside the viewport; the title when the popup fills the screen. */
const outsidePoint = async (
  page: Page,
  popup: string,
): Promise<{ readonly x: number; readonly y: number }> => {
  const box = await page.locator(popup).first().boundingBox();
  must(box !== null, "the dialog has no box");
  const size = page.viewportSize();
  const x = 4;
  const y = 4;
  const outside =
    box === null || x < box.x || y < box.y || x > box.x + box.width || y > box.y + box.height;
  if (outside && size !== null) {
    return { x, y };
  }
  const title = await page
    .locator(`${popup} h1, ${popup} h2, ${popup} [id*="title" i]`)
    .first()
    .boundingBox();
  must(title !== null, "the dialog fills the viewport and has no title to click");
  return { x: (title?.x ?? 0) + 4, y: (title?.y ?? 0) + 4 };
};

const focusedText = (page: Page): Promise<string> =>
  page.evaluate(() =>
    `${document.activeElement?.getAttribute("aria-label") ?? ""} ${document.activeElement?.textContent ?? ""}`.trim(),
  );

export const flowShareModalNested = (ctx: FlowContext): Promise<Outcome> =>
  guarded(async () => {
    const { page } = ctx;
    await gotoReady(page, draftUrl(ctx));
    await openState(page, "detail-share-modal-open");
    must(await visible(page, '[role="dialog"]'), "the share dialog is not a dialog");
    const combo = page.locator(`${SHARE_DIALOG} .pb-combobox`).first();
    await clickIt(page, combo.locator("input"), "the Invite combobox");
    await page.waitForTimeout(SETTLE);
    if (!(await visible(page, COMBO_POPUP))) {
      await clickIt(page, combo.locator("button"), "the Invite combobox chevron");
      await waitVisible(page, COMBO_POPUP, "the Invite combobox");
    }
    const point = await outsidePoint(page, SHARE_DIALOG);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(SETTLE);
    must(!(await visible(page, COMBO_POPUP)), "a click outside did not close the Invite combobox");
    must(await visible(page, SHARE_DIALOG), "a click outside the combobox closed the whole dialog");
    await clickIt(
      page,
      page.locator(`${SHARE_DIALOG} .pb-share-access .pb-select-trigger`),
      "the Access select",
    );
    await waitVisible(page, SELECT_POPUP, "the Access select");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(SETTLE);
    must(!(await visible(page, SELECT_POPUP)), "Escape did not close the Access select");
    must(await visible(page, SHARE_DIALOG), "Escape on the Access select closed the whole dialog");
    await page.keyboard.press("Escape");
    await waitGone(page, SHARE_DIALOG, "the share dialog");
    await page.waitForTimeout(SETTLE);
    const focus = await focusedText(page);
    must(/Share/.test(focus), `focus did not return to the Share button: "${focus.slice(0, 40)}"`);
    return "nested combobox and select close alone; the dialog closes last and returns focus";
  });

// --- v2: flow-overlay-exclusivity-and-cmdk ------------------------------------------------------

export const flowOverlayExclusivityAndCmdk = (ctx: FlowContext): Promise<Outcome> =>
  guarded(async () => {
    const { page } = ctx;
    const attempts = await blockWrites(page);
    await sections([
      [
        "overlay exclusivity",
        async () => {
          await gotoReady(page, `${ctx.baseUrl}/dashboard`);
          await clickIt(page, page.locator(".pb-account-trigger"), "the account menu trigger");
          await waitVisible(page, ACCOUNT, "the account menu");
          await clickIt(page, filterButton(page), "the Filter button");
          await page.waitForTimeout(SETTLE);
          must(!(await visible(page, ACCOUNT)), "opening Filter left the account menu open");
          must(await visible(page, FILTER_PANEL), "Filter did not open after the account menu");
          await clickIt(page, displayButton(page), "the Display button");
          await page.waitForTimeout(SETTLE);
          must(!(await visible(page, FILTER_PANEL)), "opening Display left the filter panel open");
          must(await visible(page, DISPLAY_PANEL), "Display did not open after the filter panel");
          await page.keyboard.press("Escape");
        },
      ],
      [
        "Control+K over Delete",
        async () => {
          await gotoReady(page, draftUrl(ctx));
          await openState(page, "detail-delete-dialog-open");
          await page.keyboard.press("Control+k");
          await page.waitForTimeout(SETTLE);
          must(
            !(await visible(page, PALETTE)),
            "Control+K opened the palette over the Delete dialog",
          );
          must(await visible(page, ALERT), "Control+K closed the Delete dialog");
          await page.keyboard.press("Escape");
          await waitGone(page, ALERT, "the Delete dialog");
          must(attempts.length === 0, `the flow sent ${attempts[0] ?? ""}`);
        },
      ],
      [
        "the palette closes",
        async () => {
          await gotoReady(page, `${ctx.baseUrl}/dashboard`);
          if (ctx.touch) {
            await clickIt(page, paletteTrigger(page), "the ⌘K trigger");
            await waitVisible(page, PALETTE, "the command palette");
            const close = page.locator(`${PALETTE} button`).filter({ hasText: /close|cancel/i });
            const labelled = page.locator(`${PALETTE} button[aria-label*="close" i]`);
            const control = (await close.count()) > 0 ? close : labelled;
            must(
              (await control.count()) > 0 && (await control.first().isVisible()),
              "the palette has no visible Close or Cancel button on a touch viewport",
            );
            await clickIt(page, control, "the palette Close button");
            await waitGone(page, PALETTE, "the palette");
            return;
          }
          await page.keyboard.press("Control+k");
          await waitVisible(page, PALETTE, "the palette (Control+K)");
          await page.keyboard.press("Escape");
          await waitGone(page, PALETTE, "the palette (Escape)");
          await page.keyboard.press("Control+k");
          await waitVisible(page, PALETTE, "the palette (Control+K again)");
          await page.keyboard.press("Control+k");
          await waitGone(page, PALETTE, "the palette (Control+K toggle)");
        },
      ],
    ]);
    return "overlays are exclusive; Control+K is ignored over Delete; the palette closes";
  });

// --- v2: flow-draft-detail-chrome ---------------------------------------------------------------

export const flowDraftDetailChrome = (ctx: FlowContext): Promise<Outcome> =>
  guarded(async () => {
    const { page } = ctx;
    const attempts = await blockWrites(page);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"])
      .catch(() => undefined);
    await gotoReady(page, draftUrl(ctx));

    await openState(page, "detail-audit-drawer-open");
    await page.keyboard.press("Escape");
    await waitGone(page, DRAWER, "the audit drawer");
    await page.waitForTimeout(SETTLE);
    const drawerFocus = await focusedText(page);
    must(
      /Audit/.test(drawerFocus),
      `focus did not return to the Audit button: "${drawerFocus.slice(0, 40)}"`,
    );

    await openState(page, "detail-more-menu-open");
    await page.keyboard.press("Escape");
    await waitGone(page, MENU, "the More menu");

    await openState(page, "detail-delete-dialog-open");
    await page.mouse.click(4, 4);
    await page.waitForTimeout(SETTLE);
    must(await visible(page, ALERT), "an outside click closed the Delete dialog");
    const confirm = page.locator("[data-confirm]").first();
    must(await confirm.isDisabled(), "Delete confirm is enabled before the person typed anything");
    const typed = page.getByLabel("Type delete to confirm");
    await typed.fill("delet");
    must(await confirm.isDisabled(), "Delete confirm is enabled before the word is complete");
    await typed.fill("delete");
    must(await confirm.isEnabled(), "Delete confirm stays disabled after typing delete");
    await page.keyboard.press("Escape");
    await waitGone(page, ALERT, "the Delete dialog");
    must(attempts.length === 0, `the flow sent ${attempts[0] ?? ""}`);

    await openState(page, "detail-share-modal-open");
    await clickIt(page, page.locator(`${SHARE_DIALOG} [data-copy]`), "the Copy link button");
    await page
      .locator(`${SHARE_DIALOG} [data-copy]`)
      .filter({ hasText: /Copied/ })
      .first()
      .waitFor({ state: "visible", timeout: 2_500 })
      .then(
        () => undefined,
        () => {
          throw new FlowAssertion('the Copy link button never showed "Copied"');
        },
      );
    return "audit drawer, More menu, Delete guard and Copy link behave";
  });

// --- v2: flow-dashboard-interactions ------------------------------------------------------------

const ROW = "[data-draft-row]";

interface RowState {
  readonly cursor: number;
  readonly selected: ReadonlyArray<number>;
}

const rowState = (page: Page): Promise<RowState> =>
  page.evaluate((selector) => {
    const rows = [...document.querySelectorAll(selector)];
    const on = (row: Element, name: string): boolean => {
      const value = row.getAttribute(name);
      return value !== null && value !== "false";
    };
    return {
      cursor: rows.findIndex((row) => on(row, "data-cursor")),
      selected: rows.flatMap((row, index) => (on(row, "data-selected") ? [index] : [])),
    };
  }, ROW);

const blurFocus = (page: Page): Promise<void> =>
  page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });

const searchValue = (page: Page): Promise<string> => page.locator("#pb-search").inputValue();

export const flowDashboardInteractions = (ctx: FlowContext): Promise<Outcome> =>
  guarded(async () => {
    const { page } = ctx;
    const dashboard = async () => {
      await gotoReady(page, `${ctx.baseUrl}/dashboard`);
    };
    await sections([
      [
        "instant search",
        async () => {
          await dashboard();
          const total = await page.locator(`${ROW}:visible`).count();
          must(total > 1, "the dashboard has too few rows to exercise");
          // Search filters at once: no Apply button, URL sync, Escape clears.
          await clickIt(page, page.locator("#pb-search"), "the search field");
          await page.keyboard.type("zzzqqq-no-such-draft");
          await page.waitForTimeout(600);
          must(
            (await page.locator(`${ROW}:visible`).count()) < total,
            "typing in search did not filter the rows",
          );
          must(!(await visible(page, "button:has-text('Apply')")), "search needs an Apply button");
          must(/[?&]q=/.test(page.url()), `search did not sync the URL: ${pathOf(page)}`);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(600);
          must((await searchValue(page)) === "", "Escape did not clear the search field");
          must(
            (await page.locator(`${ROW}:visible`).count()) === total,
            "Escape did not restore the rows",
          );
          must(!/[?&]q=/.test(page.url()), `Escape left q in the URL: ${pathOf(page)}`);
        },
      ],
      [
        "view tabs",
        async () => {
          await dashboard();
          // View tabs: plain click works; Control+click and middle click keep browser behavior.
          const tabs = page.locator(".pb-view-tab");
          must((await tabs.count()) > 1, "the dashboard has no view tabs");
          const second = tabs.nth(1);
          const secondHref = (await second.getAttribute("href")) ?? "";
          must(secondHref !== "", "the second view tab has no href");
          const startUrl = page.url();
          for (const [label, options] of [
            ["Control+click", { modifiers: ["Control"] as Array<"Control"> }],
            ["middle click", { button: "middle" as const }],
          ] as const) {
            const opened = page.context().waitForEvent("page", { timeout: 3_000 });
            await second.click(options).catch((cause: unknown) => {
              throw new FlowAssertion(
                `cannot ${label} a view tab: ${describe(cause).split("\n")[0]}`,
              );
            });
            const extra = await opened.then(
              (value) => value,
              () => {
                throw new FlowAssertion(`${label} on a view tab did not open a new tab`);
              },
            );
            await extra.close();
            must(
              page.url() === startUrl,
              `${label} on a view tab also navigated this tab to ${pathOf(page)}`,
            );
          }
          await clickIt(page, second, "a view tab");
          await page
            .waitForURL(
              (url) =>
                `${url.pathname}${url.search}` !==
                new URL(startUrl).pathname + new URL(startUrl).search,
              {
                timeout: 4_000,
              },
            )
            .catch(() => {
              throw new FlowAssertion("a plain click on a view tab did nothing");
            });
          await waitReady(page);
        },
      ],
      [
        "row menu",
        async () => {
          await dashboard();
          // Row menu opens and Escape closes it.
          await openState(page, "dashboard-row-menu-open");
          await page.keyboard.press("Escape");
          await waitGone(page, MENU, "the row menu");
        },
      ],
      [
        "keyboard shortcuts",
        async () => {
          await dashboard();
          // Keyboard shortcuts.
          await blurFocus(page);
          const start = await rowState(page);
          await page.keyboard.press("j");
          await page.waitForTimeout(200);
          const afterJ = await rowState(page);
          must(afterJ.cursor !== start.cursor, "j did not move the cursor");
          await page.keyboard.press("j");
          await page.waitForTimeout(200);
          const afterJ2 = await rowState(page);
          must(
            afterJ2.cursor === afterJ.cursor + 1,
            "a second j did not move the cursor one row down",
          );
          await page.keyboard.press("k");
          await page.waitForTimeout(200);
          must(
            (await rowState(page)).cursor === afterJ.cursor,
            "k did not move the cursor back up",
          );
          await page.keyboard.press("x");
          await page.waitForTimeout(200);
          must(
            (await rowState(page)).selected.length === 1,
            "x did not select the row under the cursor",
          );
          await page.keyboard.press("Escape");
          await page.waitForTimeout(200);
          const cleared = await rowState(page);
          must(cleared.selected.length === 0, "Escape did not clear the selection");

          await page.keyboard.press("/");
          await page.waitForTimeout(200);
          const slashFocus = await page.evaluate(() => document.activeElement?.id ?? "");
          must(slashFocus === "pb-search", "/ did not focus the search field");
          const beforeTyping = await rowState(page);
          await page.keyboard.type("jkx");
          await page.waitForTimeout(500);
          must(
            (await searchValue(page)) === "jkx",
            "typing j k x in search did not reach the field",
          );
          const whileTyping = await rowState(page);
          must(
            whileTyping.selected.length === 0 && whileTyping.cursor === beforeTyping.cursor,
            "j, k or x acted while the person typed in search",
          );
          await page.keyboard.press("Escape");
          await page.waitForTimeout(500);
          await blurFocus(page);

          await openState(page, "dashboard-account-open");
          const beforeOverlay = await rowState(page);
          await page.keyboard.press("j");
          await page.keyboard.press("x");
          await page.waitForTimeout(200);
          const whileOpen = await rowState(page);
          must(
            whileOpen.cursor === beforeOverlay.cursor && whileOpen.selected.length === 0,
            "j or x acted while the account menu was open",
          );
          await page.keyboard.press("Escape");
        },
      ],
    ]);
    return "instant search, view tabs, row menu and keyboard shortcuts behave";
  });

// --- v2: flow-nav-matrix-all-pages --------------------------------------------------------------

export const flowNavMatrixAllPages = (ctx: FlowContext): Promise<Outcome> =>
  guarded(async () => {
    const { page } = ctx;
    const errors: Array<string> = [];
    page.on("console", (message) => {
      if (message.type() === "error") {
        errors.push(message.text());
      }
    });
    page.on("pageerror", (error) => errors.push(describe(error)));
    const steps: Array<string> = [];
    const arrive = async (expected: (path: string) => boolean, via: string): Promise<void> => {
      await page
        .waitForURL((url) => expected(url.pathname), { timeout: 5_000 })
        .catch(() => {
          throw new FlowAssertion(`${via}: landed on ${pathOf(page)}`);
        });
      await waitReady(page);
      steps.push(`${via} -> ${new URL(page.url()).pathname}`);
    };
    const subnav = async (name: string, path: string): Promise<void> => {
      await clickIt(page, page.locator(".pb-subnav a", { hasText: name }), `the ${name} nav link`);
      await arrive((p) => p === path, `subnav ${name}`);
    };
    const viaPalette = async (query: string, expected: (path: string) => boolean, via: string) => {
      await clickIt(page, paletteTrigger(page), "the ⌘K trigger");
      await waitVisible(page, PALETTE, "the command palette");
      await page.keyboard.type(query);
      await page.waitForTimeout(400);
      await page.keyboard.press("Enter");
      await arrive(expected, via);
    };

    await gotoReady(page, `${ctx.baseUrl}/dashboard`);
    await subnav("Connect", "/connect");
    await subnav("API keys", "/cli/auth");
    await subnav("Drafts", "/dashboard");
    await viaPalette("Connect", (p) => p === "/connect", "Cmd+K Connect");
    await viaPalette("Drafts", (p) => p === "/dashboard", "Cmd+K Drafts");
    await viaPalette("Quarterly", (p) => p.startsWith("/dashboard/drafts/"), "Cmd+K draft");

    await clickIt(
      page,
      page.locator(".pb-detail-actions").getByRole("link", { name: /Share|Open/ }),
      "a detail action link",
    ).catch(() => undefined);
    await gotoReady(page, `${ctx.baseUrl}/dashboard`);
    await clickIt(page, page.locator(".pb-account-trigger"), "the account menu trigger");
    await waitVisible(page, ACCOUNT, "the account menu");
    await clickIt(
      page,
      page.locator(`${ACCOUNT} a`, { hasText: "API keys" }),
      "the account API keys link",
    );
    await arrive((p) => p === "/cli/auth", "Account menu API keys");

    const share = new URL(await shareHref(ctx));
    await gotoReady(page, `${ctx.baseUrl}/dashboard`);
    await page.goto(share.toString(), { waitUntil: "networkidle" });
    await waitReady(page);
    steps.push(`share page ${share.pathname}`);

    const activate = page.locator('a[href*="/cli/activate"]').first();
    await gotoReady(page, `${ctx.baseUrl}/cli/auth`);
    if ((await activate.count()) > 0) {
      await clickIt(page, activate, "the activate link");
      await arrive((p) => p === "/cli/activate", "link to activate");
    } else {
      await gotoReady(page, `${ctx.baseUrl}/cli/activate`);
      steps.push("activate page by URL");
    }
    must(errors.length === 0, `console or page errors while navigating: ${errors[0] ?? ""}`);
    return `${steps.length} navigations, no errors`;
  });

// --- v2: runners --------------------------------------------------------------------------------

export type FlowRunner = (ctx: FlowContext) => Promise<Outcome>;

export const FLOW_RUNNERS: Readonly<Record<FlowIdType, FlowRunner>> = {
  "flow-search": (ctx) => flowSearch(ctx.page),
  "flow-theme": (ctx) => flowTheme(ctx.page),
  "flow-share": (ctx) => flowShare(ctx.page),
  "flow-delete": (ctx) => flowDelete(ctx.page),
  "flow-share-page-nav": flowSharePageNav,
  "flow-share-modal-nested": flowShareModalNested,
  "flow-overlay-exclusivity-and-cmdk": flowOverlayExclusivityAndCmdk,
  "flow-draft-detail-chrome": flowDraftDetailChrome,
  "flow-dashboard-interactions": flowDashboardInteractions,
  "flow-nav-matrix-all-pages": flowNavMatrixAllPages,
};
