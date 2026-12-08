/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor, executor/no-json-parse, executor/no-instanceof-error, executor/no-unknown-error-message, executor/no-promise-catch -- a proof script: it runs once in Node, and it ends with a plain failure message */
/**
 * L3 proof of the Internet tab: a real Pressbed server, a fake Cloudflare Pages API and a real
 * headless Chromium.
 *
 *   node packages/server/test/l3/public-share-ui.ts
 *
 * It needs no network and no account:
 *
 *  1. It boots the seeded server with `PRESSBED_PUBLIC_*` set. The Cloudflare API base points at a
 *     local HTTP bridge to `FakePages`, so every deployment is real code against a fake API.
 *  2. A second local server serves what was deployed, so Chromium can open the share links.
 *  3. Chromium creates an encrypted link, a passphrase link and a public page, opens each one,
 *     meets a scan block, acks a topology finding and revokes a link. Each step checks overflow,
 *     44px targets and console errors.
 *
 * Screenshots go to `/tmp/wave3-l3-shots/` (or `PRESSBED_L3_SHOTS`). The exit code is 1 when a
 * check fails.
 */
import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519KeyPair } from "@pressbed/public-share/crypto";
import { FakePages } from "../../../public-share/test/fake-pages.ts";
import { startSeededAsync } from "../../../evals-ui/src/seed.ts";

const SHOTS = process.env["PRESSBED_L3_SHOTS"] ?? "/tmp/wave3-l3-shots";
mkdirSync(SHOTS, { recursive: true });

// --- Checks ------------------------------------------------------------------------------------

interface Result {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}
const results: Result[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  results.push({ name, ok, detail });
  if (!ok) process.stderr.write(`FAIL ${name}${detail === "" ? "" : `: ${detail}`}\n`);
};
const shots: string[] = [];

// --- Fake Cloudflare and the deployed site -----------------------------------------------------

const fake = new FakePages();

const readAll = (request: IncomingMessage): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    request.on("error", reject);
  });

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });

/** A real HTTP front for `FakePages`: the server's `fetch` reaches it through `PUBLIC_API_BASE`. */
const apiServer = createServer((request, response) => {
  void (async () => {
    const bytes = await readAll(request);
    const url = `https://api.test${request.url ?? "/"}`;
    const method = (request.method ?? "GET").toUpperCase();
    const type = request.headers["content-type"] ?? "";
    let outgoing =
      method === "POST"
        ? HttpClientRequest.post(url)
        : method === "DELETE"
          ? HttpClientRequest.delete(url)
          : HttpClientRequest.get(url);
    if (bytes.length > 0 && type.startsWith("multipart/form-data")) {
      const form = await new Request(url, {
        method,
        headers: { "content-type": type },
        body: Buffer.from(bytes),
      }).formData();
      outgoing = HttpClientRequest.bodyFormData(outgoing, form);
    } else if (bytes.length > 0) {
      outgoing = HttpClientRequest.bodyUint8Array(outgoing, bytes, type);
    }
    const reply = await Effect.runPromise(
      Effect.gen(function* () {
        const answer = yield* fake.client.execute(outgoing);
        const body = yield* answer.arrayBuffer;
        return { status: answer.status, body: new Uint8Array(body) };
      }),
    );
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(reply.body);
  })();
});

const MIME: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  css: "text/css; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  png: "image/png",
  svg: "image/svg+xml",
};

/** Serves the latest deployment, with the extensionless `/s/<id>` and `/p/<slug>` routes. */
const siteServer = createServer((request, response) => {
  const site = fake.edge ?? new Map<string, Uint8Array>();
  const path = new URL(request.url ?? "/", "http://local.test").pathname;
  const clean = path.replace(/\/$/u, "").slice(1);
  const found = [clean, `${clean}.html`, `${clean}/index.html`].find(
    (name) => name !== "" && site.has(name),
  );
  if (found === undefined) {
    response.writeHead(404, { "content-type": MIME["txt"] ?? "" });
    response.end("not found");
    return;
  }
  const ext = found.split(".").at(-1) ?? "";
  response.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  response.end(site.get(found));
});

const apiPort = await listen(apiServer);
const sitePort = await listen(siteServer);
const siteOrigin = `http://127.0.0.1:${sitePort}`;
/** The deployed site at its real path, served by the local site server. */
const local = (url: string): string => {
  const parsed = new URL(url);
  return `${siteOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
};

// --- The server --------------------------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), "pb-l3-ui-"));
const keys = await Effect.runPromise(generateEd25519KeyPair("pb-l3"));
writeFileSync(join(work, "signing.pem"), keys.privateKeyPem, { mode: 0o600 });
writeFileSync(join(work, "cf-token"), "l3-fake-cloudflare-token\n", { mode: 0o600 });
Object.assign(process.env, {
  PRESSBED_PUBLIC_HOST_S: "s.example.test",
  PRESSBED_PUBLIC_HOST_SHARE: "share.example.test",
  PRESSBED_PUBLIC_CF_ACCOUNT_ID: "acct",
  PRESSBED_PUBLIC_CF_PROJECT: "proj",
  PRESSBED_PUBLIC_CF_TOKEN_FILE: join(work, "cf-token"),
  PRESSBED_PUBLIC_SIGNING_KEY_FILE: join(work, "signing.pem"),
  PRESSBED_PUBLIC_STATE_DIR: join(work, "public-state"),
  PRESSBED_PUBLIC_API_BASE: `http://127.0.0.1:${apiPort}/client/v4`,
});

const { server, stop } = await startSeededAsync();
const base = server.baseUrl;

/** Upload one page with the bootstrap key and return its draft id. */
const upload = async (html: string): Promise<string> => {
  const reply = await fetch(`${base}/api/uploads`, {
    method: "POST",
    headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ html }),
  });
  const body = (await reply.json()) as { draftId?: string };
  if (body.draftId === undefined) throw new Error(`upload failed with ${reply.status}`);
  return body.draftId;
};

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

// Secrets are built at run time so this file never holds a token-shaped literal.
const fakeSecret = (prefix: string, length: number): string =>
  `${prefix}${"Q7x".repeat(Math.ceil(length / 3)).slice(0, length)}`;
const SECRET_LINES = [
  `-----BEGIN ${"PRIVATE"} KEY-----`,
  fakeSecret("pb_", 24),
  fakeSecret("cfut_", 24),
  fakeSecret("st.", 26),
  fakeSecret("AKIA", 16).toUpperCase(),
  `${fakeSecret("eyJ", 12)}.${fakeSecret("eyJ", 12)}.${fakeSecret("", 12)}`,
  "build.tailnet-l3.ts.net",
  "100.88.1.2",
  "10.1.2.3",
  "fd7a:115c:a1e0::1",
];
const secretsDraft = await upload(
  page("L3 secrets page", SECRET_LINES.map((line) => `<p>${line}</p>`).join("")),
);
const topologyDraft = await upload(
  page(
    "L3 topology page",
    "<p>The build host is build.tailnet-l3.ts.net at 100.88.1.2.</p><p>The cache is 10.1.2.3.</p>",
  ),
);
const living = server.ids.livingWithGit;
const disabledDraft = server.ids.disabled;

// --- Browser -----------------------------------------------------------------------------------

const findChromium = (): string | undefined => {
  const explicit = process.env["PRESSBED_L3_CHROMIUM"];
  if (explicit !== undefined && explicit !== "") return explicit;
  if (existsSync("/usr/bin/chromium")) return "/usr/bin/chromium";
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  return readdirSync(cache)
    .filter((name) => /^chromium-\d+$/u.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
    .map((name) => join(cache, name, "chrome-linux64", "chrome"))
    .find((path) => existsSync(path));
};

interface Viewport {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}
type Scheme = "light" | "dark";

const DESKTOP: Viewport = { name: "desktop-1280x800", width: 1280, height: 800 };
const MATRIX: ReadonlyArray<readonly [Viewport, ReadonlyArray<Scheme>]> = [
  [DESKTOP, ["light", "dark"]],
  [{ name: "tablet-768x1024", width: 768, height: 1024 }, ["light"]],
  [{ name: "mobile-390x844", width: 390, height: 844 }, ["light", "dark"]],
  [{ name: "folded-portrait-382x580", width: 382, height: 580 }, ["light", "dark"]],
  [{ name: "folded-landscape-594x368", width: 594, height: 368 }, ["light", "dark"]],
];

interface Watch {
  readonly errors: string[];
  readonly dialogs: string[];
}

const watch = (target: Page): Watch => {
  const seen: Watch = { errors: [], dialogs: [] };
  target.on("console", (message) => {
    if (message.type() === "error") seen.errors.push(message.text());
  });
  target.on("pageerror", (error) => void seen.errors.push(`page error: ${error.message}`));
  target.on("dialog", (dialog) => {
    seen.dialogs.push(dialog.type());
    void dialog.accept();
  });
  return seen;
};

const openContext = async (
  browser: Browser,
  view: Viewport,
  scheme: Scheme,
): Promise<BrowserContext> => {
  const context = await browser.newContext({
    viewport: { width: view.width, height: view.height },
    colorScheme: scheme,
    deviceScaleFactor: 1,
    // The dialog opens with a short scale-in; measure the settled layout, as the UI evals do.
    reducedMotion: "reduce",
    hasTouch: view !== DESKTOP,
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await context.addCookies([
    { name: "tailplan_theme", value: scheme, url: base },
    { name: server.ownerCookie.name, value: server.ownerCookie.value, url: base },
  ]);
  return context;
};

const noOverflow = (target: Page): Promise<boolean> =>
  target.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
  );

/** Visible controls in `scope` that are smaller than 44px on a side. */
const smallTargets = (target: Page, scope: string): Promise<string[]> =>
  target.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (root === null) return ["no scope"];
    const controls = root.querySelectorAll<HTMLElement>(
      'button, a[href], [role="tab"], [role="checkbox"], input:not([type="checkbox"]), label:has(input[type="checkbox"])',
    );
    const small: string[] = [];
    for (const control of controls) {
      const style = getComputedStyle(control);
      // A checkbox box sits in its label, and the label is the target. The box must stay square.
      const label = control.matches(".pb-checkbox") ? control.closest(".pb-checkbox-label") : null;
      if (label !== null) {
        const own = control.getBoundingClientRect();
        if (Math.abs(own.width - own.height) > 0.5) {
          small.push(`checkbox squashed ${own.width}x${own.height}`);
        }
      }
      const box = (label ?? control).getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || style.visibility === "hidden") continue;
      // A control inside a scroll area that is scrolled out of view still has its size.
      if (box.width < 43.5 || box.height < 43.5) {
        const name = (control.getAttribute("aria-label") ?? control.textContent ?? "")
          .trim()
          .slice(0, 30);
        small.push(`${control.tagName.toLowerCase()}[${name}] ${box.width}x${box.height}`);
      }
    }
    return small;
  }, scope);

/** The panel's header and footer stay inside the viewport. */
const pinned = (target: Page, head: string, foot: string): Promise<string> =>
  target.evaluate(
    ([headSel, footSel]) => {
      const top = document.querySelector(headSel ?? "");
      const bottom = document.querySelector(footSel ?? "");
      if (top === null || bottom === null) return "missing";
      const a = top.getBoundingClientRect();
      const b = bottom.getBoundingClientRect();
      const height = window.innerHeight;
      return a.top >= -1 && a.bottom <= height + 1 && b.top >= -1 && b.bottom <= height + 1
        ? "ok"
        : `head ${a.top}-${a.bottom}, foot ${b.top}-${b.bottom}, viewport ${height}`;
    },
    [head, foot],
  );

const shot = async (
  target: Page,
  name: string,
  view: Viewport,
  scheme: Scheme,
  fullPage = false,
): Promise<void> => {
  const path = join(SHOTS, `${view.name}-${scheme}-${name}.png`);
  await target.screenshot({ path, fullPage });
  shots.push(path);
};

/** A short screen: the standalone card scrolls with the page instead of pinning its frame. */
const SHORT = 440;

/**
 * The standalone card on a short screen: no inner scroll box, and every control and field of the
 * active tab panel shows in full once the page scrolls to it.
 */
const flowsWithPage = (target: Page): Promise<string> =>
  target.evaluate(() => {
    const card = document.querySelector(".pb-share-card");
    const panel = document.querySelector<HTMLElement>(".pb-share-card .pb-tab-panel:not([hidden])");
    if (card === null || panel === null) return "missing";
    const problems: string[] = [];
    if (getComputedStyle(card).maxHeight !== "none") problems.push("the card has a max height");
    if (panel.scrollHeight > panel.clientHeight + 1) {
      problems.push(`the panel clips ${panel.scrollHeight - panel.clientHeight}px`);
    }
    const panelBox = panel.getBoundingClientRect();
    for (const field of panel.querySelectorAll<HTMLElement>(
      ".pb-public-field, .pb-public-composer-actions, .pb-public-row, button, input",
    )) {
      const box = field.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.top < panelBox.top - 1 || box.bottom > panelBox.bottom + 1) {
        problems.push(`${field.className || field.tagName} is cut`);
      }
    }
    return problems.length === 0 ? "ok" : problems.join(", ");
  });

/** Overflow, targets and the pinned frame, then the screenshot. */
const audit = async (
  target: Page,
  name: string,
  view: Viewport,
  scheme: Scheme,
  frame: { readonly scope: string; readonly head: string; readonly foot: string },
): Promise<void> => {
  const label = `${view.name} ${scheme} ${name}`;
  check(`${label}: no horizontal scroll`, await noOverflow(target));
  // As in the UI evals, the 44px rule holds on touch viewports; desktop keeps 36px pointer controls.
  if (view !== DESKTOP) {
    const small = await smallTargets(target, frame.scope);
    check(`${label}: every control is at least 44px`, small.length === 0, small.join(", "));
  }
  if (frame === STANDALONE) {
    const flow = await flowsWithPage(target);
    check(`${label}: the card scrolls with the page and clips nothing`, flow === "ok", flow);
  } else {
    const frameState = await pinned(target, frame.head, frame.foot);
    check(`${label}: header and footer stay pinned`, frameState === "ok", frameState);
  }
  await shot(target, name, view, scheme);
  // The whole page too when the standalone card scrolls past the viewport.
  if (frame === STANDALONE && (view.height <= SHORT || name === "standalone-public-composer")) {
    await shot(target, `${name}-fullpage`, view, scheme, true);
  }
};

const MODAL = {
  scope: ".pb-share-dialog-tabs",
  head: ".pb-share-dialog-tabs .pb-dialog-title",
  foot: ".pb-share-dialog-tabs .pb-dialog-actions",
};
const STANDALONE = {
  scope: ".pb-share-card",
  head: ".pb-share-card .pb-share-card-head",
  foot: ".pb-share-card .pb-share-card-foot",
};

const internetTab = (target: Page) => target.getByRole("tab", { name: /^Internet · \d+$/u });
const banner = (target: Page) => target.locator(".pb-public-banner");

const openModal = async (target: Page, draft: string): Promise<void> => {
  await target.goto(`${base}/dashboard/drafts/${draft}`);
  await target.getByRole("button", { name: "Share", exact: true }).click();
  await internetTab(target).click();
  await target.locator(".pb-public-panel").waitFor({ state: "visible" });
};

const openStandalone = async (target: Page, draft: string): Promise<void> => {
  await target.goto(`${base}/dashboard/drafts/${draft}/share?tab=internet`);
  await target.locator(".pb-public-panel").waitFor({ state: "visible" });
};

/** Create an encrypted link from the open panel and return its one-time URL. */
const createEncrypted = async (target: Page, passphrase = ""): Promise<string> => {
  await target.getByRole("button", { name: "New encrypted link" }).click();
  if (passphrase !== "") await target.locator("#pb-public-passphrase").fill(passphrase);
  await target.getByRole("button", { name: "Create encrypted link" }).click();
  await banner(target).waitFor({ state: "visible", timeout: 20000 });
  return (await target.locator(".pb-public-url").innerText()).trim();
};

const copyBanner = async (target: Page): Promise<void> => {
  await banner(target).getByRole("button", { name: "Copy link" }).click();
  await banner(target).getByText("Copied ✓").waitFor({ state: "visible" });
};

const frameText = async (target: Page): Promise<string> => {
  const handle = await target.locator("#pb-frame").elementHandle();
  const frame = await handle?.contentFrame();
  return frame === null || frame === undefined ? "" : frame.locator("body").innerText();
};

const realErrors = (seen: Watch): string[] =>
  // Chromium asks for /favicon.ico by itself on the site server.
  seen.errors.filter((text) => !text.startsWith("Failed to load resource"));

// --- Flows -------------------------------------------------------------------------------------

/** The full set at desktop: e2ee, passphrase, public, scan block, topology ack, revoke. */
const desktopFlows = async (browser: Browser, scheme: Scheme): Promise<void> => {
  const view = DESKTOP;
  const label = `${view.name} ${scheme}`;
  const context = await openContext(browser, view, scheme);
  const tab = await context.newPage();
  const seen = watch(tab);

  // Modal: the Internet tab.
  await openModal(tab, living);
  await audit(tab, "modal-internet", view, scheme, MODAL);

  // E2EE: the one-time banner, then the reader opens it.
  const url = await createEncrypted(tab);
  check(
    `${label}: the banner warns that the key is shown once`,
    await banner(tab)
      .getByText("Shown once — this encryption key is not stored. Copy it now.")
      .isVisible(),
  );
  check(`${label}: the URL carries the key in its fragment`, /#k=/u.test(url), url);
  // Outside press is blocked while the key is uncopied.
  await tab.mouse.click(5, 5);
  check(
    `${label}: an outside press keeps the dialog while the key is uncopied`,
    await banner(tab).isVisible(),
  );
  await audit(tab, "banner", view, scheme, MODAL);
  await copyBanner(tab);
  check(`${label}: Copy says Copied ✓`, await banner(tab).getByText("Copied ✓").isVisible());
  const copied = await tab.evaluate(() => navigator.clipboard.readText());
  check(`${label}: the clipboard holds the one-time URL`, copied === url);

  const reader = await context.newPage();
  const readerSeen = watch(reader);
  await reader.goto(local(url));
  await reader.locator("#pb-doc").waitFor({ state: "visible", timeout: 20000 });
  check(
    `${label}: the encrypted link decrypts in the browser`,
    (await frameText(reader)).includes("Platform reliability review"),
  );
  await reader.locator("#pb-colo").click();
  await reader.locator("#pb-drawer").waitFor({ state: "visible" });
  const props = await reader.locator("#pb-props").innerText();
  check(`${label}: the signature badge says Verified`, props.includes("Ed25519 · Verified"), props);
  check(
    `${label}: the reader has no console error`,
    realErrors(readerSeen).length === 0,
    realErrors(readerSeen).join(" | "),
  );
  await shot(reader, "reader-verified", view, scheme);
  await reader.close();

  // Passphrase link.
  await tab.getByRole("button", { name: "Dismiss" }).click();
  const sealed = await createEncrypted(tab, "correct horse l3");
  check(
    `${label}: the passphrase banner says to send it separately`,
    await banner(tab).getByText("Send the passphrase separately.").isVisible(),
  );
  await copyBanner(tab);
  const locked = await context.newPage();
  const lockedSeen = watch(locked);
  await locked.goto(local(sealed));
  await locked.locator("#pb-pass").waitFor({ state: "visible", timeout: 20000 });
  await locked.locator("#pb-pw").fill("correct horse l3");
  await locked.getByRole("button", { name: "Open" }).click();
  await locked.locator("#pb-doc").waitFor({ state: "visible", timeout: 20000 });
  check(
    `${label}: the passphrase unlocks the link`,
    (await frameText(locked)).includes("Platform reliability review"),
  );
  check(
    `${label}: the passphrase reader has no console error`,
    realErrors(lockedSeen).length === 0,
    realErrors(lockedSeen).join(" | "),
  );
  await locked.close();

  // Standalone page: public page.
  await openStandalone(tab, living);
  await audit(tab, "standalone-internet", view, scheme, STANDALONE);
  await tab.getByRole("button", { name: "New public page" }).click();
  const slug = `l3-${scheme}-notes`;
  await tab.locator("#pb-public-slug").fill(slug);
  const publish = tab.getByRole("button", { name: "Publish public page" });
  check(`${label}: Publish waits for the acknowledgement`, await publish.isDisabled());
  await tab.getByRole("checkbox", { name: /Anyone on the internet/u }).click();
  await publish.click();
  await banner(tab).waitFor({ state: "visible", timeout: 20000 });
  const publicUrl = (await tab.locator(".pb-public-url").innerText()).trim();
  check(
    `${label}: the public URL uses the slug`,
    new URL(publicUrl).pathname.replace(/\/$/u, "") === `/p/${slug}`,
    publicUrl,
  );
  const open = banner(tab).getByRole("link", { name: "Open" });
  check(`${label}: Open links to the public page`, (await open.getAttribute("href")) === publicUrl);
  await audit(tab, "public-banner", view, scheme, STANDALONE);
  const publicPage = await context.newPage();
  const publicSeen = watch(publicPage);
  await publicPage.goto(local(publicUrl));
  check(
    `${label}: the public page serves the draft`,
    (await publicPage.content()).includes("Platform reliability review"),
  );
  check(
    `${label}: the public page has no console error`,
    realErrors(publicSeen).length === 0,
    realErrors(publicSeen).join(" | "),
  );
  await publicPage.close();

  // Revoke with the two-step confirm, then the tombstone.
  await openStandalone(tab, living);
  const row = tab.locator(".pb-public-row", { hasText: `/p/${slug}` });
  await row.getByRole("button", { name: "Revoke" }).click();
  check(
    `${label}: the public confirm warns the slug stays locked`,
    await row.getByText("This slug stays locked for 8 days.").isVisible(),
  );
  await audit(tab, "revoke-confirm", view, scheme, STANDALONE);
  await row.getByRole("button", { name: "Revoke link" }).click();
  await tab.waitForFunction(
    (path) => {
      const rows = [...document.querySelectorAll(".pb-public-row")];
      const match = rows.find((item) => item.textContent?.includes(path));
      return match === undefined || match.textContent?.includes("Revoking…") === true;
    },
    `/p/${slug}`,
    { timeout: 20000 },
  );
  await tab.waitForTimeout(500);
  const tomb = await context.newPage();
  await tomb.goto(local(publicUrl));
  check(
    `${label}: the revoked path serves the tombstone`,
    (await tomb.content()).includes("The owner removed this document."),
  );
  await tomb.close();

  // Scan block: credentials, grouped and capped at 8, no ack.
  await openStandalone(tab, secretsDraft);
  await tab.getByRole("button", { name: "New encrypted link" }).click();
  await tab.getByRole("button", { name: "Create encrypted link" }).click();
  const callout = tab.locator(".pb-scan-callout");
  await callout.waitFor({ state: "visible", timeout: 20000 });
  const groups = await callout.locator(".pb-scan-group").count();
  check(`${label}: the scan callout shows at most 8 groups`, groups === 8, String(groups));
  check(
    `${label}: the scan callout says how many more`,
    await callout.getByText(/^and \d+ more$/u).isVisible(),
  );
  check(
    `${label}: a credential block has no ack`,
    (await callout.getByRole("checkbox").count()) === 0,
  );
  await audit(tab, "scan-blocked", view, scheme, STANDALONE);

  // Topology: ack, then create. Light only: every create counts toward the 20-an-hour limit.
  if (scheme === "light") await topologyAck(tab, label);

  // Disabled draft.
  await openStandalone(tab, disabledDraft);
  check(
    `${label}: a disabled draft says why it cannot create links`,
    await tab.getByText("Enable this draft to create new internet links.").isVisible(),
  );
  check(
    `${label}: a disabled draft disables both create buttons`,
    (await tab.getByRole("button", { name: "New encrypted link" }).isDisabled()) &&
      (await tab.getByRole("button", { name: "New public page" }).isDisabled()),
  );

  check(
    `${label}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await context.close();
};

const topologyAck = async (tab: Page, label: string): Promise<void> => {
  await openStandalone(tab, topologyDraft);
  await tab.getByRole("button", { name: "New encrypted link" }).click();
  await tab.getByRole("button", { name: "Create encrypted link" }).click();
  await tab.locator(".pb-scan-callout").waitFor({ state: "visible", timeout: 20000 });
  await tab.getByRole("checkbox", { name: /I reviewed these topology references/u }).click();
  await tab.getByRole("button", { name: "Create encrypted link" }).click();
  await banner(tab).waitFor({ state: "visible", timeout: 20000 });
  check(`${label}: the topology ack lets the link go out`, await banner(tab).isVisible());
  await copyBanner(tab);
};

/** Opening the composer scrolls it into view: its title and first field clear the sticky header. */
const revealed = async (target: Page, label: string, mode: string): Promise<void> => {
  await target.locator(".pb-public-composer").waitFor({ state: "visible", timeout: 5000 });
  await target.waitForTimeout(100);
  const state = await target.evaluate(() => {
    const composer = document.querySelector(".pb-public-composer");
    const title = document.querySelector(".pb-public-composer h3");
    const field = document.querySelector(".pb-public-composer .pb-public-field");
    if (composer === null || title === null || field === null) return "missing";
    const navBottom = Math.max(
      0,
      document.querySelector(".pb-header")?.getBoundingClientRect().bottom ?? 0,
      document.querySelector(".pb-subnav")?.getBoundingClientRect().bottom ?? 0,
    );
    const a = composer.getBoundingClientRect();
    const t = title.getBoundingClientRect();
    const b = field.getBoundingClientRect();
    return a.top < window.innerHeight &&
      a.bottom > navBottom &&
      t.top >= navBottom - 1 &&
      t.bottom <= window.innerHeight + 1 &&
      b.top >= navBottom - 1 &&
      b.bottom <= window.innerHeight + 1
      ? "ok"
      : `navBottom ${navBottom}, composer ${a.top}-${a.bottom}, title ${t.top}-${t.bottom}, first field ${b.top}-${b.bottom}, viewport ${window.innerHeight}`;
  });
  check(`${label}: the ${mode} composer scrolls into view`, state === "ok", state);
};

/**
 * The modal and the standalone page at one viewport. Light touch viewports also create a link,
 * show the banner and test the unload warning; the rest stay under the hourly create limit.
 */
const viewportFlow = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const label = `${view.name} ${scheme}`;
  const context = await openContext(browser, view, scheme);
  const tab = await context.newPage();
  const seen = watch(tab);
  await openModal(tab, living);
  await audit(tab, "modal-internet", view, scheme, MODAL);
  if (view !== DESKTOP && scheme === "light") {
    await createEncrypted(tab, "viewport pass");
    await audit(tab, "modal-banner", view, scheme, MODAL);
    // The page warns before it unloads while the key is uncopied.
    await tab.goto(`${base}/dashboard`).catch(() => undefined);
    check(
      `${label}: leaving with an uncopied key asks first`,
      seen.dialogs.includes("beforeunload"),
      seen.dialogs.join(","),
    );
  }
  await openStandalone(tab, living);
  await audit(tab, "standalone-internet", view, scheme, STANDALONE);
  await tab.getByRole("button", { name: "New encrypted link" }).click();
  await revealed(tab, label, "encrypted");
  await audit(tab, "standalone-composer", view, scheme, STANDALONE);
  await tab.getByRole("button", { name: "Cancel" }).click();
  await tab.getByRole("button", { name: "New public page" }).click();
  await revealed(tab, label, "public");
  await audit(tab, "standalone-public-composer", view, scheme, STANDALONE);
  check(
    `${label}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await context.close();
};

// --- Run ---------------------------------------------------------------------------------------

const executablePath = findChromium();
let browser: Browser | undefined;
try {
  if (executablePath === undefined) throw new Error("no Chromium found; set PRESSBED_L3_CHROMIUM");
  browser = await chromium.launch({ executablePath, headless: true });
  for (const scheme of ["light", "dark"] as const) await desktopFlows(browser, scheme);
  for (const [view, schemes] of MATRIX) {
    for (const scheme of schemes) await viewportFlow(browser, view, scheme);
  }
} catch (error) {
  check("the run finished", false, error instanceof Error ? error.message : String(error));
} finally {
  await browser?.close();
  await stop();
  apiServer.close();
  siteServer.close();
}

const failed = results.filter((result) => !result.ok);
process.stdout.write(
  `${results.length - failed.length}/${results.length} checks pass, ${fake.posts} deployments, ${shots.length} screenshots in ${SHOTS}\n`,
);
for (const path of shots) process.stdout.write(`  ${path}\n`);
process.exit(failed.length === 0 ? 0 : 1);
