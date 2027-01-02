import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext } from "playwright-core";
import { injectDocumentChromeAndToc } from "@pressbed/core/html-rewriters";
import { render as renderTheme } from "@pressbed/themes/render";
import { bundle as bundleUi } from "@pressbed/ui/bundler";
import { generateEd25519KeyPair, generateShareId, STATIC_PUBLIC_CSP } from "@pressbed/public-share";
import { buildPublicBundle } from "../../public-share/src/public-bundle.ts";
import { api, csrfOf, firstCookie, send, Server, serverLayer, TOKEN } from "./support/blackbox.ts";
import type { Req, Running } from "./support/blackbox.ts";

const view = (server: Running, path: string, req: Req = {}) =>
  send(server, path, { accept: "text/html", token: null, ...req });

const upload = (server: Running, payload: Record<string, unknown>) =>
  Effect.map(api(server, "/api/uploads", { json: payload }), (res) => {
    assert.isTrue(
      [200, 201].includes(res.status),
      `upload answered ${res.status}: ${JSON.stringify(res.body)}`,
    );
    return res;
  });

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const CHROMIUM_PATH =
  process.env["PRESSBED_CHROMIUM"] ||
  (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : "/usr/bin/google-chrome");

const longMarkdown = [
  "# Quarterly Platform Reliability Review",
  "",
  "This review covers availability, latency budgets, and capacity headroom across all clusters.",
  "",
  "## Executive Summary",
  "",
  Array.from(
    { length: 12 },
    (_, i) => `Summary paragraph ${i + 1}: steady SLO performance across regions.`,
  ).join("\n\n"),
  "",
  "## Latency & Throughput",
  "",
  Array.from(
    { length: 12 },
    (_, i) => `Latency detail ${i + 1}: tail latency remained within budget.`,
  ).join("\n\n"),
  "",
  "### Regional Breakdown",
  "",
  Array.from(
    { length: 10 },
    (_, i) => `Region note ${i + 1}: US-East and EU-Central balanced.`,
  ).join("\n\n"),
  "",
  "## Capacity Plan",
  "",
  Array.from(
    { length: 12 },
    (_, i) => `Capacity item ${i + 1}: headroom preserved through next quarter.`,
  ).join("\n\n"),
].join("\n");

const buildWideReportHtml = (interactive: boolean): string => {
  const scriptBlock = interactive
    ? `<script>document.documentElement.setAttribute("data-chart-ran","yes");</script>`
    : "";
  const raw =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="pressbed-ui" content="1 pack=press archetype=report">' +
    "<title>Wide Infrastructure Report</title></head><body><main>" +
    '<header data-part="cover"><p data-part="folio">Q4 2026</p><h1>Wide Infrastructure Report</h1></header>' +
    '<section id="overview"><h2>Overview</h2>' +
    Array.from(
      { length: 10 },
      (_, i) => `<p>Overview body ${i + 1}: wide report measure 72rem.</p>`,
    ).join("") +
    "</section>" +
    '<section id="telemetry"><h2>Telemetry &amp; Charts</h2>' +
    '<figure data-slot="viz"><div style="height:260px;background:var(--card)">Chart Stage</div></figure>' +
    "<h3>Throughput Breakdown</h3>" +
    Array.from(
      { length: 10 },
      (_, i) => `<p>Telemetry detail ${i + 1}: p99 steady across shards.</p>`,
    ).join("") +
    "</section>" +
    '<section id="actions"><h2>Recommended Actions</h2>' +
    Array.from(
      { length: 10 },
      (_, i) => `<p>Action item ${i + 1}: automate canary promotion.</p>`,
    ).join("") +
    "</section>" +
    `${scriptBlock}</main></body></html>`;
  return bundleUi(raw, "standalone")[0];
};

const buildSpecHtml = (): string => {
  const raw =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="pressbed-ui" content="1 pack=press archetype=spec">' +
    "<title>Protocol Specification</title></head><body><main>" +
    '<header data-part="cover"><h1>Protocol Specification</h1></header>' +
    '<nav data-part="toc" aria-label="Contents"><ol>' +
    '<li><a href="#scope">Scope</a></li>' +
    '<li><a href="#wire">Wire Format</a></li>' +
    '<li><a href="#security">Security</a></li>' +
    "</ol></nav>" +
    '<section id="scope"><h2>Scope</h2>' +
    Array.from({ length: 12 }, (_, i) => `<p>Scope paragraph ${i + 1}.</p>`).join("") +
    "</section>" +
    '<section id="wire"><h2>Wire Format</h2>' +
    Array.from({ length: 12 }, (_, i) => `<p>Wire format paragraph ${i + 1}.</p>`).join("") +
    "</section>" +
    '<section id="security"><h2>Security</h2>' +
    Array.from({ length: 12 }, (_, i) => `<p>Security paragraph ${i + 1}.</p>`).join("") +
    "</section>" +
    "</main></body></html>";
  return bundleUi(raw, "standalone")[0];
};

const signInOwner = (server: Running) =>
  Effect.gen(function* () {
    const dash = yield* view(server, "/dashboard");
    const login = yield* view(server, "/auth/sign-in", {
      method: "POST",
      body: new URLSearchParams({
        csrf: csrfOf(dash.text),
        next: "/dashboard",
        token: TOKEN,
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: firstCookie(dash),
      },
    });
    assert.strictEqual(login.status, 303);
    return firstCookie(login);
  });

const withBrowser = <A, E>(run: (browser: Browser) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch({ executablePath: CHROMIUM_PATH })),
        (b) => Effect.promise(() => b.close()),
      );
      return yield* run(browser);
    }),
  );

const withContext = (
  browser: Browser,
  options: Parameters<Browser["newContext"]>[0],
  run: (ctx: BrowserContext) => Promise<void>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Effect.acquireRelease(
        Effect.promise(() => browser.newContext(options)),
        (c) => Effect.promise(() => c.close()),
      );
      yield* Effect.promise(() => run(ctx));
    }),
  );

const verifyOwnerFlows = async (
  ownerCtx: BrowserContext,
  base: string,
  ownerCookie: string,
  ids: { readonly mdId: string; readonly reportId: string; readonly specId: string },
): Promise<void> => {
  const [cookieName, cookieValue] = ownerCookie.split("=");
  await ownerCtx.addCookies([{ name: cookieName ?? "", value: cookieValue ?? "", url: base }]);
  const page = await ownerCtx.newPage();
  await page.goto(`${base}/d/${ids.reportId}`, { waitUntil: "networkidle" });

  assert.strictEqual(
    await page.evaluate(() => document.documentElement.getAttribute("data-chart-ran")),
    "yes",
  );

  const at1280 = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    const trigger = sr?.querySelector<HTMLButtonElement>("[data-toc-trigger]");
    return { railHidden: rail?.hidden ?? null, hasTrigger: trigger !== null };
  });
  assert.isTrue(at1280.hasTrigger);
  assert.isTrue(at1280.railHidden, "1280px wide report must not auto-dock rail");

  await page.evaluate(() => {
    const btn = document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-toc-trigger]");
    btn?.click();
  });
  const popOpen = await page.evaluate(() => {
    const pop = document.querySelector("tailplan-bar")?.shadowRoot?.getElementById("tp-toc-pop");
    return pop?.matches(":popover-open") ?? false;
  });
  assert.isTrue(popOpen, "TOC popover must open");

  await page.evaluate(() => {
    const link = document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLAnchorElement>('#tp-toc-pop a[data-toc-id="telemetry"]');
    link?.click();
  });
  await page.waitForFunction(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    const pop = sr?.getElementById("tp-toc-pop");
    const target = document.getElementById("telemetry");
    const active = sr?.querySelector('.toc-link[aria-current="location"]');
    const top = target?.getBoundingClientRect().top ?? -1;
    return (
      !(pop?.matches(":popover-open") ?? false) &&
      top >= 48 &&
      top <= 160 &&
      active?.getAttribute("data-toc-id") === "telemetry"
    );
  });
  const afterJump = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    const pop = sr?.getElementById("tp-toc-pop");
    const target = document.getElementById("telemetry");
    const active = sr?.querySelector('.toc-link[aria-current="location"]');
    return {
      popOpen: pop?.matches(":popover-open") ?? false,
      targetTop: target?.getBoundingClientRect().top ?? -1,
      activeId: active?.getAttribute("data-toc-id") ?? null,
    };
  });
  assert.isFalse(afterJump.popOpen, "TOC popover must auto-dismiss after click");
  assert.isAtLeast(afterJump.targetTop, 48, "target heading must clear top bar");
  assert.strictEqual(afterJump.activeId, "telemetry");

  await page.setViewportSize({ width: 1720, height: 960 });
  await page.waitForFunction(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    return rail !== null && rail !== undefined && !rail.hidden;
  });
  const at1720 = await page.evaluate(() => {
    const host = document.querySelector("tailplan-bar");
    const sr = host?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    const main = document.querySelector("main");
    const railRect = rail?.getBoundingClientRect();
    const mainRect = main?.getBoundingClientRect();
    return {
      dataTocJs: host?.getAttribute("data-toc-js") ?? null,
      railHidden: rail?.hidden ?? true,
      railLeft: railRect?.left ?? 0,
      mainRight: mainRect?.right ?? 0,
      railRight: railRect?.right ?? 0,
    };
  });
  assert.strictEqual(at1720.dataTocJs, "true");
  assert.isFalse(at1720.railHidden, "1720px wide report must auto-dock rail");
  assert.isAbove(at1720.railLeft, at1720.mainRight + 10);
  assert.isAtMost(at1720.railRight, 1720);

  for (const expectedId of ["overview", "telemetry", "actions"] as const) {
    await page.evaluate((id) => {
      document.getElementById(id)?.scrollIntoView({ behavior: "instant", block: "start" });
    }, expectedId);
    await page.waitForFunction((wanted) => {
      const sr = document.querySelector("tailplan-bar")?.shadowRoot;
      const active = sr?.querySelector('[data-toc-rail] .toc-link[aria-current="location"]');
      return active?.getAttribute("data-toc-id") === wanted;
    }, expectedId);
    const activeCounts = await page.evaluate(() => {
      const sr = document.querySelector("tailplan-bar")?.shadowRoot;
      const railLinks = Array.from(
        sr?.querySelectorAll<HTMLAnchorElement>("[data-toc-rail] .toc-link") ?? [],
      );
      const ariaActive = railLinks.filter(
        (el) => el.getAttribute("aria-current") === "location",
      ).length;
      const visuallyBold = railLinks.filter(
        (el) => Number(getComputedStyle(el).fontWeight) >= 600,
      ).length;
      return { ariaActive, visuallyBold };
    });
    assert.strictEqual(
      activeCounts.ariaActive,
      1,
      `expected 1 aria-current at section=${expectedId}`,
    );
    assert.strictEqual(
      activeCounts.visuallyBold,
      1,
      `expected 1 bold active link at section=${expectedId}`,
    );
  }

  await page.evaluate(() => {
    document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-toc-trigger]")
      ?.click();
  });
  const afterDockedTriggerClick = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    return {
      railHidden: sr?.querySelector<HTMLElement>("[data-toc-rail]")?.hidden ?? false,
      popOpen: sr?.getElementById("tp-toc-pop")?.matches(":popover-open") ?? false,
      dockBtnHidden: sr?.querySelector<HTMLElement>("[data-toc-dock]")?.hidden ?? true,
    };
  });
  assert.isTrue(
    afterDockedTriggerClick.railHidden,
    "clicking Contents while docked must collapse rail",
  );
  assert.isFalse(afterDockedTriggerClick.popOpen, "must not show two simultaneous TOC panels");
  assert.isFalse(afterDockedTriggerClick.dockBtnHidden);

  await page.evaluate(() => {
    document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-toc-trigger]")
      ?.click();
  });
  const afterCollapsedTriggerClick = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    return {
      railHidden: sr?.querySelector<HTMLElement>("[data-toc-rail]")?.hidden ?? false,
      popOpen: sr?.getElementById("tp-toc-pop")?.matches(":popover-open") ?? false,
    };
  });
  assert.isTrue(afterCollapsedTriggerClick.railHidden);
  assert.isTrue(afterCollapsedTriggerClick.popOpen);

  await page.evaluate(() => {
    document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-toc-dock]")
      ?.click();
  });
  const afterRedock = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    return {
      railHidden: sr?.querySelector<HTMLElement>("[data-toc-rail]")?.hidden ?? true,
      popOpen: sr?.getElementById("tp-toc-pop")?.matches(":popover-open") ?? true,
    };
  });
  assert.isFalse(afterRedock.railHidden);
  assert.isFalse(afterRedock.popOpen);

  await page.evaluate(() => {
    const btn = document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-toc-undock]");
    btn?.click();
  });
  const collapsed = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    return {
      railHidden: sr?.querySelector<HTMLElement>("[data-toc-rail]")?.hidden ?? false,
      dockBtnHidden: sr?.querySelector<HTMLElement>("[data-toc-dock]")?.hidden ?? true,
    };
  });
  assert.isTrue(collapsed.railHidden);
  assert.isFalse(collapsed.dockBtnHidden);

  await page.goto(`${base}/d/${ids.specId}`, { waitUntil: "networkidle" });
  await page.waitForFunction(
    () => document.querySelector("tailplan-bar")?.getAttribute("data-toc-js") === "true",
  );
  const specState = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    const barNav = sr?.querySelector<HTMLElement>("nav.bar");
    const nativeToc = document.querySelector<HTMLElement>('nav[data-part="toc"]');
    window.scrollTo(0, 500);
    return {
      railHidden: rail?.hidden ?? false,
      barBottom: barNav?.getBoundingClientRect().bottom ?? 0,
      nativeTocTop: nativeToc?.getBoundingClientRect().top ?? 0,
    };
  });
  assert.isTrue(specState.railHidden, "spec with native TOC must not show duplicate rail");
  assert.isAtLeast(specState.nativeTocTop, specState.barBottom);

  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${base}/d/${ids.mdId}`, { waitUntil: "networkidle" });
  await page.waitForFunction(
    () => document.querySelector("tailplan-bar")?.getAttribute("data-toc-js") === "true",
  );
  const mobileState = await page.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    const bar = sr?.querySelector<HTMLElement>("nav.bar");
    const barRect = bar?.getBoundingClientRect();
    const controls = Array.from(
      sr?.querySelectorAll<HTMLElement>("nav.bar a, nav.bar button") ?? [],
    ).map((el) => {
      const r = el.getBoundingClientRect();
      return { cls: el.className, left: r.left, right: r.right };
    });
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      barLeft: barRect?.left ?? 0,
      barRight: barRect?.right ?? 0,
      controls,
    };
  });
  assert.isFalse(mobileState.overflow, "360px mobile must have zero horizontal overflow");
  assert.isAtLeast(mobileState.controls.length, 4);
  for (const ctrl of mobileState.controls) {
    assert.isAtLeast(ctrl.left, mobileState.barLeft - 1, `${ctrl.cls} clipped left`);
    assert.isAtMost(ctrl.right, mobileState.barRight + 1, `${ctrl.cls} clipped right`);
  }
  for (let i = 1; i < mobileState.controls.length; i += 1) {
    const prev = mobileState.controls[i - 1]!;
    const curr = mobileState.controls[i]!;
    assert.isAtMost(prev.right, curr.left + 1, `${prev.cls} overlaps ${curr.cls}`);
  }
};

const verifyAnonymousAndSharedBar = async (
  anonCtx: BrowserContext,
  base: string,
  mdId: string,
): Promise<void> => {
  const anonPage = await anonCtx.newPage();
  await anonPage.goto(`${base}/d/${mdId}`, { waitUntil: "networkidle" });
  const anonState = await anonPage.evaluate(() => {
    const host = document.querySelector("pressbed-toc");
    const sr = host?.shadowRoot;
    return {
      hasBar: document.querySelector("tailplan-bar") !== null,
      hasTocHost: host !== null,
      hasTrigger: sr?.querySelector("[data-toc-trigger]") !== null,
      railDocked: !(sr?.querySelector<HTMLElement>("[data-toc-rail]")?.hidden ?? true),
    };
  });
  assert.isFalse(anonState.hasBar);
  assert.isTrue(anonState.hasTocHost);
  assert.isTrue(anonState.hasTrigger);
  assert.isTrue(anonState.railDocked);

  const authorScriptBlocked = await anonPage.evaluate(() => {
    const s = document.createElement("script");
    s.textContent = "window.__authorScriptExecuted = true;";
    document.body.appendChild(s);
    return Reflect.get(window, "__authorScriptExecuted") !== true;
  });
  assert.isTrue(authorScriptBlocked, "un-nonced author inline script must be blocked by CSP");

  const sharedViewHtml =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    "<title>Shared Private Draft</title></head><body>" +
    "<main><h1>Shared Private Draft</h1><h2>Alpha</h2><p>First.</p><h2>Beta</h2><p>Second.</p></main>" +
    "</body></html>";
  const injectedShared = injectDocumentChromeAndToc(sharedViewHtml, {
    bar: {
      base: "https://private.example.test",
      manage: false,
      draftId: "shared123",
      title: "Shared Private Draft",
      version: 1,
      returnPath: "/d/shared-view",
      shareUrl: "https://private.example.test/d/shared-view/share",
    },
    toc: true,
    includeScript: true,
  });
  const sharedBarPage = await anonCtx.newPage();
  await sharedBarPage.route("https://private.example.test/d/shared-view", (route) =>
    route.fulfill({
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: injectedShared.html,
    }),
  );
  await sharedBarPage.goto("https://private.example.test/d/shared-view");
  await sharedBarPage.evaluate(() => {
    document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-toc-trigger]")
      ?.click();
  });
  const tocOpenFirst = await sharedBarPage.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    return {
      toc: sr?.getElementById("tp-toc-pop")?.matches(":popover-open") ?? false,
      link: sr?.getElementById("tp-bar-link")?.matches(":popover-open") ?? false,
    };
  });
  assert.deepStrictEqual(tocOpenFirst, { toc: true, link: false });

  await sharedBarPage.evaluate(() => {
    document
      .querySelector("tailplan-bar")
      ?.shadowRoot?.querySelector<HTMLButtonElement>('[popovertarget="tp-bar-link"]')
      ?.click();
  });
  const linkOpenSecond = await sharedBarPage.evaluate(() => {
    const sr = document.querySelector("tailplan-bar")?.shadowRoot;
    return {
      toc: sr?.getElementById("tp-toc-pop")?.matches(":popover-open") ?? false,
      link: sr?.getElementById("tp-bar-link")?.matches(":popover-open") ?? false,
    };
  });
  assert.deepStrictEqual(linkOpenSecond, { toc: false, link: true });
};

const verifyLateWideVizAndEmptyId = async (
  ctx: BrowserContext,
  base: string,
  longVizId: string,
): Promise<void> => {
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.goto(`${base}/d/${longVizId}`, { waitUntil: "networkidle" });
  await page.waitForFunction(
    () => document.querySelector("pressbed-toc")?.getAttribute("data-toc-js") === "true",
  );
  const at1360 = await page.evaluate(() => {
    const sr = document.querySelector("pressbed-toc")?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    const emptyHeading = document.getElementById("empty-id-heading");
    return {
      railHidden: rail?.hidden ?? false,
      emptyHeadingTag: emptyHeading?.tagName ?? null,
    };
  });
  assert.isTrue(at1360.railHidden, "rail must not dock at 1360px when late wide viz exists");
  assert.strictEqual(at1360.emptyHeadingTag, "H2");

  await page.evaluate(() => {
    const sr = document.querySelector("pressbed-toc")?.shadowRoot;
    sr?.querySelector<HTMLButtonElement>("[data-toc-trigger]")?.click();
    sr?.querySelector<HTMLAnchorElement>('#tp-toc-pop a[data-toc-id="empty-id-heading"]')?.click();
  });
  await page.waitForFunction(() => {
    const sr = document.querySelector("pressbed-toc")?.shadowRoot;
    const popOpen = sr?.getElementById("tp-toc-pop")?.matches(":popover-open") ?? false;
    const top = document.getElementById("empty-id-heading")?.getBoundingClientRect().top ?? -1;
    return !popOpen && top >= 40 && top <= 160;
  });
  const jumpedTop = await page.evaluate(
    () => document.getElementById("empty-id-heading")?.getBoundingClientRect().top ?? -1,
  );
  assert.isAtLeast(jumpedTop, 40);

  await page.setViewportSize({ width: 1720, height: 960 });
  await page.waitForFunction(() => {
    const sr = document.querySelector("pressbed-toc")?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    return rail !== null && rail !== undefined && !rail.hidden;
  });
  const at1720 = await page.evaluate(() => {
    const sr = document.querySelector("pressbed-toc")?.shadowRoot;
    const rail = sr?.querySelector<HTMLElement>("[data-toc-rail]");
    const viz = document.querySelector<HTMLElement>('[data-slot="viz"]');
    return {
      railHidden: rail?.hidden ?? true,
      railLeft: rail?.getBoundingClientRect().left ?? 0,
      vizRight: viz?.getBoundingClientRect().right ?? 0,
    };
  });
  assert.isFalse(at1720.railHidden, "rail must dock at 1720px with comfortable gutter");
  assert.isAbove(at1720.railLeft, at1720.vizRight + 10);
};

const verifyPrototypeKeyedHeadings = async (
  ctx: BrowserContext,
  base: string,
  ownerCookie: string,
  draftId: string,
): Promise<void> => {
  const [cookieName, cookieValue] = ownerCookie.split("=");
  await ctx.addCookies([{ name: cookieName ?? "", value: cookieValue ?? "", url: base }]);
  const page = await ctx.newPage();
  await page.goto(`${base}/d/${draftId}`, { waitUntil: "networkidle" });
  await page.waitForFunction(
    () => document.querySelector("tailplan-bar")?.getAttribute("data-toc-js") === "true",
  );

  const headingTags = await page.evaluate(() => ({
    constructor: document.getElementById("constructor")?.tagName ?? null,
    tostring: document.getElementById("tostring")?.tagName ?? null,
    toString: document.getElementById("toString")?.tagName ?? null,
    proto: document.getElementById("__proto__")?.tagName ?? null,
  }));
  assert.deepStrictEqual(headingTags, {
    constructor: "H2",
    tostring: "H2",
    toString: "H2",
    proto: "H2",
  });

  const expectedSections = [
    { id: "constructor", label: "Constructor" },
    { id: "tostring", label: "toString" },
    { id: "toString", label: "Explicit toString" },
    { id: "__proto__", label: "Proto" },
  ] as const;

  for (const section of expectedSections) {
    await page.evaluate((id) => {
      document.getElementById(id)?.scrollIntoView({ behavior: "instant", block: "start" });
    }, section.id);
    await page.waitForFunction(
      ({ wantedId, wantedLabel }) => {
        const sr = document.querySelector("tailplan-bar")?.shadowRoot;
        const active = sr?.querySelector('.toc-link[aria-current="location"]');
        const label = sr?.querySelector("[data-toc-label]")?.textContent?.trim();
        return active?.getAttribute("data-toc-id") === wantedId && label === wantedLabel;
      },
      { wantedId: section.id, wantedLabel: section.label },
    );
    const state = await page.evaluate(() => {
      const sr = document.querySelector("tailplan-bar")?.shadowRoot;
      const active = sr?.querySelector('.toc-link[aria-current="location"]');
      return {
        activeId: active?.getAttribute("data-toc-id") ?? null,
        label: sr?.querySelector("[data-toc-label]")?.textContent?.trim() ?? null,
      };
    });
    assert.strictEqual(state.activeId, section.id);
    assert.strictEqual(state.label, section.label);
  }
};

const verifyPublicStaticShare = async (
  ctx: BrowserContext,
  staticPublicHtml: string,
): Promise<void> => {
  const page = await ctx.newPage();
  await page.route("https://share.example.test/p/public-review/", (route) =>
    route.fulfill({
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": STATIC_PUBLIC_CSP,
      },
      body: staticPublicHtml,
    }),
  );
  await page.goto("https://share.example.test/p/public-review/");
  await page.locator("pressbed-toc >> [data-toc-trigger]").click();
  assert.isTrue(await page.locator("pressbed-toc >> #tp-toc-pop").isVisible());
  await page.locator('pressbed-toc >> #tp-toc-pop a[href="#capacity-plan"]').click();
  assert.isTrue(page.url().endsWith("#capacity-plan"));
};

const runBrowserChecks = (
  base: string,
  ownerCookie: string,
  ids: {
    readonly mdId: string;
    readonly reportId: string;
    readonly specId: string;
    readonly longVizId: string;
  },
  staticPublicHtml: string,
) =>
  withBrowser((browser) =>
    Effect.gen(function* () {
      yield* withContext(
        browser,
        { viewport: { width: 1280, height: 800 }, colorScheme: "light" },
        (ctx) => verifyOwnerFlows(ctx, base, ownerCookie, ids),
      );
      yield* withContext(
        browser,
        { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        (ctx) => verifyAnonymousAndSharedBar(ctx, base, ids.mdId),
      );
      yield* withContext(
        browser,
        { viewport: { width: 1360, height: 800 }, colorScheme: "light" },
        (ctx) => verifyLateWideVizAndEmptyId(ctx, base, ids.longVizId),
      );
      yield* withContext(
        browser,
        { viewport: { width: 1280, height: 800 }, javaScriptEnabled: false },
        (ctx) => verifyPublicStaticShare(ctx, staticPublicHtml),
      );
    }),
  );

describe("adaptive persistent TOC server and browser verification", () => {
  it.layer(serverLayer())("serve-time enforcement, CSP, and browser behavior", (it) => {
    it.effect("enforces CSP nonces safely, preserves SHA-256, and honors bypasses", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const ownerCookie = yield* signInOwner(server);
        const mdHtml = (yield* renderTheme(longMarkdown, { filename: "review.md" })).doc;
        const interactiveReport = buildWideReportHtml(true);
        const optOutHtml =
          '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<meta name="pressbed-toc" content="off"><title>Opt Out</title></head>' +
          "<body><h2>One</h2><h2>Two</h2></body></html>";

        const staticRes = yield* upload(server, { html: mdHtml, visibility: "link" });
        const staticId = String(staticRes.body["draftId"]);
        const interactiveRes = yield* upload(server, {
          html: interactiveReport,
          visibility: "link",
          allowScripts: true,
        });
        const interactiveId = String(interactiveRes.body["draftId"]);
        const optOutId = String(
          (yield* upload(server, { html: optOutHtml, visibility: "link" })).body["draftId"],
        );

        const ownerStatic = yield* view(server, `/d/${staticId}`, {
          headers: { Cookie: ownerCookie },
        });
        assert.strictEqual(ownerStatic.status, 200);
        assert.include(ownerStatic.text, "<tailplan-bar>");
        assert.include(ownerStatic.text, 'popovertarget="tp-toc-pop"');
        assert.strictEqual(ownerStatic.headers["pressbed-content-sha256"], sha256(mdHtml));
        const csp1 = ownerStatic.headers["content-security-policy"] ?? "";
        const nonceMatch1 = /script-src 'nonce-([^']+)'/.exec(csp1);
        assert.isNotNull(nonceMatch1);
        assert.include(csp1, "script-src-attr 'none'");
        assert.notInclude(csp1, "script-src 'unsafe-inline'");

        const ownerStatic2 = yield* view(server, `/d/${staticId}`, {
          headers: { Cookie: ownerCookie },
        });
        const nonceMatch2 = /script-src 'nonce-([^']+)'/.exec(
          ownerStatic2.headers["content-security-policy"] ?? "",
        );
        assert.isNotNull(nonceMatch2);
        assert.notStrictEqual(nonceMatch1?.[1], nonceMatch2?.[1]);

        const anonStatic = yield* view(server, `/d/${staticId}`);
        assert.strictEqual(anonStatic.status, 200);
        assert.notInclude(anonStatic.text, "<tailplan-bar>");
        assert.include(anonStatic.text, "<pressbed-toc>");
        assert.strictEqual(anonStatic.headers["pressbed-content-sha256"], sha256(mdHtml));

        const interactiveView = yield* view(server, `/d/${interactiveId}`, {
          headers: { Cookie: ownerCookie },
        });
        const interactiveCsp = interactiveView.headers["content-security-policy"] ?? "";
        assert.include(interactiveCsp, "script-src 'unsafe-inline'");
        assert.notInclude(interactiveCsp, "'nonce-");
        assert.include(interactiveView.text, "data-pb-toc");

        for (const bypass of [
          yield* view(server, `/d/${staticId}/raw`, { headers: { Cookie: ownerCookie } }),
          yield* view(server, `/d/${staticId}?chrome=0`, { headers: { Cookie: ownerCookie } }),
          yield* view(server, `/d/${staticId}?verify`, { headers: { Cookie: ownerCookie } }),
          yield* view(server, `/d/${staticId}`, {
            headers: { Cookie: ownerCookie, "User-Agent": "pressbed/0.15.0" },
          }),
        ]) {
          assert.strictEqual(bypass.text, mdHtml);
        }

        const optOutView = yield* view(server, `/d/${optOutId}`, {
          headers: { Cookie: ownerCookie },
        });
        assert.include(optOutView.text, "<tailplan-bar>");
        assert.notInclude(optOutView.text, 'id="tp-toc-pop"');
        assert.include(optOutView.headers["content-security-policy"] ?? "", "script-src 'none'");
      }),
    );

    it.effect(
      "proves private-bar compatibility, CSP enforcement, scrollspy, adaptive docking, mobile, and public share in Chromium",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const ownerCookie = yield* signInOwner(server);
          const mdHtml = (yield* renderTheme(longMarkdown, { filename: "review.md" })).doc;
          const reportHtml = buildWideReportHtml(true);
          const specHtml = buildSpecHtml();

          const mdId = String(
            (yield* upload(server, { html: mdHtml, visibility: "link" })).body["draftId"],
          );
          const reportId = String(
            (yield* upload(server, { html: reportHtml, visibility: "link", allowScripts: true }))
              .body["draftId"],
          );
          const specId = String(
            (yield* upload(server, { html: specHtml, visibility: "link" })).body["draftId"],
          );
          const longVizHtml =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            "<title>Late Wide Viz & Empty ID</title>" +
            "<style>body{margin:0}main{max-width:1152px;margin:48px auto;padding:0 24px}" +
            "main>p,main>h1,main>h2{max-width:680px;margin:12px auto}" +
            'figure[data-slot="viz"]{width:1100px;max-width:100%;margin:24px auto;height:200px}</style>' +
            "</head><body><main><h1>Long Prose Before Wide Chart</h1>" +
            '<h2 id="">Empty ID Heading</h2>' +
            Array.from({ length: 180 }, (_, i) => `<p>Prose item ${i + 1}.</p>`).join("") +
            '<h2>Late Wide Chart</h2><figure data-slot="viz"><div>Wide 1100px chart</div></figure>' +
            "</main></body></html>";
          const longVizId = String(
            (yield* upload(server, { html: longVizHtml, visibility: "link" })).body["draftId"],
          );
          const base = `http://127.0.0.1:${server.port}`;

          const keys = yield* generateEd25519KeyPair("browser-pub-toc");
          const pubBundle = yield* buildPublicBundle({
            doc: {
              entry: "index.html",
              pages: { "index.html": mdHtml },
              externalLinks: [],
              title: "Public Review",
            },
            slug: "public-review",
            shareId: generateShareId(),
            host: "share.example.test",
            publishedAt: "2027-01-01T00:00:00.000Z",
            expiresAt: null,
            signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
          });
          const staticPublicHtml = String(pubBundle.files["index.html"]);

          yield* runBrowserChecks(
            base,
            ownerCookie,
            { mdId, reportId, specId, longVizId },
            staticPublicHtml,
          );
        }),
      60_000,
    );

    it.effect(
      "retains prototype-keyed heading IDs in scrollspy targets and updates trigger label",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const ownerCookie = yield* signInOwner(server);
          const protoHtml =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            "<title>Prototype Keyed Headings</title>" +
            "<style>body{margin:0}main{max-width:720px;margin:0 auto;padding:24px}" +
            ".intro{min-height:240px}section{min-height:900px}</style>" +
            "</head><body><main><h1>Prototype Keyed Headings</h1>" +
            '<div class="intro"><p>Opening notes.</p></div>' +
            "<section><h2>Constructor</h2><p>Constructor details.</p></section>" +
            "<section><h2>toString</h2><p>Lowercased slug details.</p></section>" +
            '<section><h2 id="toString">Explicit toString</h2><p>Explicit toString details.</p></section>' +
            '<section><h2 id="__proto__">Proto</h2><p>Proto details.</p></section>' +
            "</main></body></html>";
          const draftId = String(
            (yield* upload(server, { html: protoHtml, visibility: "link" })).body["draftId"],
          );
          const base = `http://127.0.0.1:${server.port}`;

          yield* withBrowser((browser) =>
            withContext(
              browser,
              { viewport: { width: 1280, height: 800 }, colorScheme: "light" },
              (ctx) => verifyPrototypeKeyedHeadings(ctx, base, ownerCookie, draftId),
            ),
          );
        }),
      60_000,
    );
  });
});
