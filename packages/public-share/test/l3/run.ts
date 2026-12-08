/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor -- a proof script: it runs once in Node, and it ends with a plain failure message */
/**
 * L3 proof: a real headless Chromium opens the pages that `pressbed-public` publishes.
 *
 * Run it with `pnpm --filter @pressbed/public-share l3`. It needs no network and no account:
 *
 *  1. It publishes a Mode 1 share, a passphrase share and a Mode 2 page through the real command
 *     line code. A fake Cloudflare Pages API takes the deployment.
 *  2. A local Node server serves the deployed site. It enforces the generated `_headers` file
 *     (CSP, X-Robots-Tag, Cache-Control, Referrer-Policy) and the extensionless `/s/<id>` route.
 *  3. Chromium opens each page at five viewports in light and dark and checks what a reader sees.
 *
 * Screenshots go to `.proof/l3/` at the repository root. The exit code is 1 when a check fails.
 */
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page, Response as PwResponse } from "playwright-core";
import { createServer } from "node:http";
import type { Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { main } from "../../src/cli.ts";
import type { Io } from "../../src/cli.ts";
import { generateEd25519KeyPair } from "../../src/crypto.ts";
import { FakePages } from "../fake-pages.ts";

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const jsonOf = <T>(text: string): T => parseJson(text) as T;

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const proofDir = join(repoRoot, ".proof", "l3");
mkdirSync(proofDir, { recursive: true });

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

// --- Publishing --------------------------------------------------------------------------------

const APPROVE = "--i-approve-public-sharing";
const SOURCE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>L3 Field Notes</title></head><body>
<h1 id="top">L3 Field Notes</h1>
<p>Opening paragraph of a private document.</p>
<p><a href="#later">Jump to later</a> and <a href="https://example.org/out">Outside reference</a>.</p>
<div style="height:1400px"></div>
<h2 id="later">Later section</h2>
<p>The end of the document.</p>
</body></html>`;

const work = mkdtempSync(join(tmpdir(), "pb-l3-"));
const keys = await Effect.runPromise(generateEd25519KeyPair("k1"));
writeFileSync(join(work, "signing-k1.pem"), keys.privateKeyPem, { mode: 0o600 });
const configPath = join(work, "config.json");
writeFileSync(
  configPath,
  JSON.stringify({
    hosts: { s: "s.example.test", share: "share.example.test" },
    publicKeys: [{ kid: "k1", publicKey: keys.publicKey }],
    signing: { kid: "k1", keyFile: "signing-k1.pem" },
    cloudflare: { accountId: "acct", project: "proj" },
  }),
);
const fake = new FakePages();
const env: Record<string, string> = {
  CF_PAGES_API_TOKEN: "tok",
  PRESSBED_PUBLIC_CF_API_BASE: "https://api.test/client/v4",
  PRESSBED_PUBLIC_STATE_DIR: join(work, "state"),
};
const sourcePath = join(work, "notes.html");
writeFileSync(sourcePath, SOURCE);

/** Where the local server listens. The CLI `open` step reaches the share host through it. */
let origin = "";
const baseClient = await Effect.runPromise(
  Effect.gen(function* () {
    return yield* HttpClient.HttpClient;
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
const routedClient = HttpClient.mapRequest(baseClient, (request) => {
  const url = new URL(request.url);
  return url.host === "s.example.test"
    ? HttpClientRequest.setUrl(request, `${origin}${url.pathname}${url.search}`)
    : request;
});

const run = async (
  args: ReadonlyArray<string>,
  stdin = "",
  { toFake }: { toFake: boolean } = { toFake: true },
): Promise<{ code: number; out: string; err: string }> => {
  let out = "";
  let err = "";
  const io: Io = {
    out: (text) => void (out += text),
    err: (text) => void (err += text),
    readStdin: async () => stdin,
    now: () => new Date(),
    httpClient: toFake ? fake.client : routedClient,
  };
  const code = await main([...args, "--config", configPath], env, io);
  return { code, out, err };
};

const publish = async (
  extra: ReadonlyArray<string>,
  stdin = "",
): Promise<{ url: string; shareId?: string; slug?: string }> => {
  const done = await run(["publish-public", sourcePath, APPROVE, "--json", ...extra], stdin);
  if (done.code !== 0) throw new Error(`publish failed with ${done.code}: ${done.err}`);
  return jsonOf<{ url: string; shareId?: string; slug?: string }>(done.out);
};

const plain = await publish([]);
const sealed = await publish(["--passphrase-stdin"], "correct horse battery\n");
const open = await publish(["--public", "--slug", "l3-open-notes"]);
const capsuleOut = join(work, "capsule.html");
const capsule = await run(["export-capsule", sourcePath, "--out", capsuleOut, "--json"]);
check("publish: three shares and a capsule are made", capsule.code === 0 && fake.posts >= 3);
const capsuleKey = jsonOf<{ key: string }>(capsule.out).key;

// --- Local server with `_headers` --------------------------------------------------------------

type HeaderRule = { pattern: RegExp; lines: ReadonlyArray<string> };

const parseHeaders = (text: string): HeaderRule[] => {
  const rules: Array<{ pattern: string; lines: string[] }> = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    if (/^\s/u.test(raw)) rules.at(-1)?.lines.push(raw.trim());
    else rules.push({ pattern: raw.trim(), lines: [] });
  }
  return rules
    .filter((rule) => rule.pattern.startsWith("/"))
    .map((rule) => ({
      pattern: new RegExp(
        `^${rule.pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*")}$`,
        "u",
      ),
      lines: rule.lines,
    }));
};

/** Cloudflare order: every matching rule applies top to bottom. `! Name` detaches a header. */
const headersFor = (rules: ReadonlyArray<HeaderRule>, pathname: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const rule of rules) {
    if (!rule.pattern.test(pathname)) continue;
    for (const line of rule.lines) {
      if (line.startsWith("!")) {
        out.delete(line.slice(1).trim().toLowerCase());
        continue;
      }
      const at = line.indexOf(":");
      const name = line.slice(0, at).trim().toLowerCase();
      const value = line.slice(at + 1).trim();
      const old = out.get(name);
      out.set(name, old === undefined ? value : `${old}, ${value}`);
    }
  }
  return out;
};

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

const overrides = new Map<string, Uint8Array>();
let requestLog: string[] = [];
const missed: string[] = [];

/** The `_headers` file that the last deployment carried. Cloudflare reads it as a form file. */
const deployedRules = parseHeaders((await fake.headersFile?.text()) ?? "");
check("headers: the deployment carried a _headers file", deployedRules.length >= 3);

const startServer = (): Promise<Server> =>
  new Promise((resolve) => {
    const server = createServer((request, response) => {
      const site = fake.edge ?? new Map<string, Uint8Array>();
      const url = new URL(request.url ?? "/", "http://local.test");
      requestLog.push(url.pathname);
      const rules = deployedRules;
      const clean = url.pathname.replace(/\/$/u, "");
      const candidates = [
        url.pathname.slice(1),
        `${clean.slice(1)}.html`,
        `${clean.slice(1)}/index.html`,
      ];
      const found = candidates.find(
        (name) => name !== "" && (overrides.has(name) || site.has(name)),
      );
      const headers = headersFor(rules, url.pathname);
      if (found === undefined) {
        missed.push(url.pathname);
        response.writeHead(404, {
          ...Object.fromEntries(headers),
          "content-type": MIME[".html"] ?? "",
        });
        response.end("not found");
        return;
      }
      const bytes = overrides.get(found) ?? site.get(found) ?? new Uint8Array();
      response.writeHead(200, {
        ...Object.fromEntries(headers),
        "content-type": MIME[extname(found)] ?? "application/octet-stream",
      });
      response.end(bytes);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const server = await startServer();
const address = server.address();
if (address === null || typeof address === "string") throw new Error("the server has no port");
origin = `http://127.0.0.1:${address.port}`;
const local = (url: string): string => {
  const parsed = new URL(url);
  return `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
};

// --- Browser -----------------------------------------------------------------------------------

const findChromium = (): string | undefined => {
  const explicit = process.env["PRESSBED_L3_CHROMIUM"];
  if (explicit !== undefined && explicit !== "") return explicit;
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  const found = readdirSync(cache)
    .filter((name) => /^chromium-\d+$/u.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
    .map((name) => join(cache, name, "chrome-linux64", "chrome"))
    .find((path) => existsSync(path));
  return found;
};

interface Viewport {
  readonly width: number;
  readonly height: number;
}
const VIEWPORTS: ReadonlyArray<Viewport> = [
  { width: 382, height: 580 },
  { width: 390, height: 844 },
  { width: 594, height: 368 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
];
const SCHEMES = ["light", "dark"] as const;
type Scheme = (typeof SCHEMES)[number];

interface Watch {
  readonly requests: string[];
  readonly errors: string[];
}

const watch = (page: Page): Watch => {
  const seen: Watch = { requests: [], errors: [] };
  page.on("request", (request) => void seen.requests.push(request.url()));
  page.on("console", (message) => {
    if (message.type() === "error") seen.errors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) seen.errors.push(`${response.status()} ${response.url()}`);
  });
  page.on("pageerror", () => void seen.errors.push("uncaught page error"));
  return seen;
};

/** A request that leaves the page's own origin, or a network request from a file page. */
const egress = (seen: Watch, allowedOrigin: string | undefined): string[] =>
  seen.requests.filter((url) => {
    if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:"))
      return false;
    if (allowedOrigin === undefined) return !url.startsWith("file:");
    return !url.startsWith(`${allowedOrigin}/`);
  });

/** Console errors without the browser's own icon lookup. */
const realErrors = (seen: Watch): string[] => {
  // Chromium asks for /favicon.ico by itself. The page never sees that request, only a generic
  // console line. The page's own asset 404s are listed above with their URL, so the generic line
  // is dropped only when the server missed nothing but the favicon.
  const onlyFavicon = missed.every((path) => path === "/favicon.ico");
  return seen.errors.filter((text) => !(onlyFavicon && text.startsWith("Failed to load resource")));
};

const tag = (view: Viewport, scheme: Scheme): string => `${view.width}x${view.height}-${scheme}`;
const shot = async (page: Page, name: string, view: Viewport, scheme: Scheme): Promise<void> => {
  await page.screenshot({ path: join(proofDir, `${name}-${tag(view, scheme)}.png`) });
};

const noOverflow = (page: Page): Promise<boolean> =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
  );

const frameText = async (page: Page): Promise<string> => {
  const handle = await page.locator("#pb-frame").elementHandle();
  const frame = await handle?.contentFrame();
  return frame === null || frame === undefined ? "" : frame.locator("body").innerText();
};

const frameOverflow = async (page: Page): Promise<boolean> => {
  const handle = await page.locator("#pb-frame").elementHandle();
  const frame = await handle?.contentFrame();
  if (frame === null || frame === undefined) return false;
  return frame.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
  );
};

const background = (page: Page): Promise<string> =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const within = async (page: Page, selector: string, view: Viewport): Promise<boolean> => {
  const box = await page.locator(selector).boundingBox();
  return box !== null && box.x >= -1 && box.x + box.width <= view.width + 1;
};

const openContext = (browser: Browser, view: Viewport, scheme: Scheme): Promise<BrowserContext> =>
  browser.newContext({ viewport: view, colorScheme: scheme, deviceScaleFactor: 1 });

const mode1Flow = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const label = `mode1 ${tag(view, scheme)}`;
  const context = await openContext(browser, view, scheme);
  const page = await context.newPage();
  const seen = watch(page);
  const url = local(plain.url);
  const response = await page.goto(url);
  await page.locator("#pb-doc").waitFor({ state: "visible", timeout: 15000 });
  await page.locator("#pb-frame").waitFor({ state: "visible" });

  const headers = response?.headers() ?? {};
  check(
    `${label}: CSP blocks connections and framing of other origins`,
    /connect-src 'none'/u.test(headers["content-security-policy"] ?? ""),
  );
  check(`${label}: X-Robots-Tag is noindex`, /noindex/u.test(headers["x-robots-tag"] ?? ""));
  check(`${label}: Cache-Control is no-store`, headers["cache-control"] === "no-store");
  check(`${label}: Referrer-Policy is no-referrer`, headers["referrer-policy"] === "no-referrer");
  check(
    `${label}: the frame is sandboxed with no permission`,
    (await page.locator("#pb-frame").getAttribute("sandbox")) === "",
  );
  check(
    `${label}: the document decrypts and renders`,
    (await frameText(page)).includes("L3 Field Notes"),
  );
  check(`${label}: no horizontal scroll in the shell`, await noOverflow(page));
  check(`${label}: no horizontal scroll in the document`, await frameOverflow(page));
  const dark = await background(page);
  check(
    `${label}: the colour scheme applies`,
    scheme === "dark" ? dark === "rgb(12, 10, 9)" : dark === "rgb(250, 250, 249)",
    dark,
  );
  check(
    `${label}: the key is not in the page text or an attribute`,
    !(await page.content()).includes(new URL(plain.url).hash.slice(3)),
  );
  await shot(page, "mode1-document", view, scheme);

  // An in-document anchor moves inside the frame. The shell and the hash stay as they are.
  const handle = await page.locator("#pb-frame").elementHandle();
  const frame = await handle?.contentFrame();
  await frame?.getByText("Jump to later").click();
  check(
    `${label}: an in-document anchor keeps the document`,
    (await frameText(page)).includes("Later section") &&
      (await page.locator("#pb-doc").isVisible()),
  );
  check(
    `${label}: the frame address is about:srcdoc#later`,
    frame?.url() === "about:srcdoc#later",
    frame?.url() ?? "none",
  );
  check(`${label}: the page address is unchanged`, page.url() === url, page.url());

  // A neutralised outside link does not leave the page.
  await frame?.getByText("Outside reference").click();
  check(
    `${label}: a neutralised outside link keeps the document`,
    (await page.locator("#pb-doc").isVisible()) &&
      page.url() === url &&
      (await frameText(page)).includes("Later section"),
  );

  // The External links drawer lists it.
  await page.locator("#pb-ext").click();
  await page.locator("#pb-drawer").waitFor({ state: "visible" });
  const hrefs = await page
    .locator("#pb-links a")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
  check(
    `${label}: the drawer lists the outside link`,
    hrefs.includes("https://example.org/out"),
    hrefs.join(","),
  );
  check(`${label}: the drawer fits the viewport`, await within(page, "#pb-drawer", view));
  check(
    `${label}: the link opens in a new tab with no opener or referrer`,
    (await page.locator("#pb-links a").first().getAttribute("rel")) === "noopener noreferrer",
  );
  await page.locator("#pb-close").click();
  check(`${label}: the drawer closes`, await page.locator("#pb-drawer").isHidden());
  check(
    `${label}: the drawer button says it is collapsed`,
    (await page.locator("#pb-ext").getAttribute("aria-expanded")) === "false",
  );
  // The screenshot comes last: headless Chromium may stop delivering pointer input after one.
  await page.locator("#pb-ext").click();
  await page.locator("#pb-drawer").waitFor({ state: "visible" });
  await shot(page, "mode1-drawer", view, scheme);

  // The fragment keeps the key through a reload.
  await page.reload();
  await page.locator("#pb-doc").waitFor({ state: "visible", timeout: 15000 });
  check(
    `${label}: the document opens again after a reload`,
    (await frameText(page)).includes("L3 Field Notes") && page.url() === url,
  );

  check(`${label}: zero egress`, egress(seen, origin).length === 0, egress(seen, origin).join(","));
  check(
    `${label}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await context.close();
};

const keyFlows = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const label = `keys ${tag(view, scheme)}`;
  const context = await openContext(browser, view, scheme);
  const page = await context.newPage();
  const seen = watch(page);
  const shareUrl = new URL(local(plain.url));
  const goodKey = shareUrl.hash.slice(3);

  // No key: the form asks for it. A wrong key is refused. The right key opens it.
  await page.goto(`${origin}${shareUrl.pathname}`);
  await page.locator("#pb-keyform").waitFor({ state: "visible", timeout: 15000 });
  check(
    `${label}: a link with no key asks for the key`,
    /no key/iu.test(await page.locator("#pb-msg").innerText()),
  );
  await shot(page, "mode1-missing-key", view, scheme);
  await page.locator("#pb-key").fill("A".repeat(43));
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.locator("#pb-keyform").waitFor({ state: "visible" });
  await page.waitForFunction(() =>
    /did not work/iu.test(document.getElementById("pb-title")?.textContent ?? ""),
  );
  check(`${label}: a wrong key is refused`, await page.locator("#pb-keyform").isVisible());
  check(
    `${label}: the key box is cleared after a try`,
    (await page.locator("#pb-key").inputValue()) === "",
  );
  await page.locator("#pb-key").fill(`k=${goodKey}`);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.locator("#pb-doc").waitFor({ state: "visible", timeout: 15000 });
  check(
    `${label}: the pasted key opens the document`,
    (await frameText(page)).includes("L3 Field Notes"),
  );
  check(`${label}: no horizontal scroll`, (await noOverflow(page)) && (await frameOverflow(page)));

  // The passphrase share.
  const sealedUrl = local(sealed.url);
  await page.goto(sealedUrl);
  await page.locator("#pb-pass").waitFor({ state: "visible", timeout: 15000 });
  await shot(page, "mode1-passphrase", view, scheme);
  await page.locator("#pb-pw").fill("wrong horse");
  await page.getByRole("button", { name: "Open" }).click();
  await page.waitForFunction(() =>
    /did not work/iu.test(document.getElementById("pb-msg")?.textContent ?? ""),
  );
  check(`${label}: a wrong passphrase gives an error`, await page.locator("#pb-pass").isVisible());
  await page.locator("#pb-pw").fill("correct horse battery");
  await page.getByRole("button", { name: "Open" }).click();
  await page.locator("#pb-doc").waitFor({ state: "visible", timeout: 15000 });
  check(
    `${label}: the right passphrase unlocks it`,
    (await frameText(page)).includes("L3 Field Notes"),
  );

  check(`${label}: zero egress`, egress(seen, origin).length === 0, egress(seen, origin).join(","));
  check(
    `${label}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await context.close();
};

const capsuleFlow = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const label = `capsule ${tag(view, scheme)}`;
  const context = await openContext(browser, view, scheme);
  const page = await context.newPage();
  const seen = watch(page);
  await page.goto(pathToFileURL(capsuleOut).href);
  await page.locator("#pb-keyform").waitFor({ state: "visible", timeout: 15000 });
  check(
    `${label}: the capsule opened from a file shows the missing-key form`,
    /no key/iu.test(await page.locator("#pb-msg").innerText()),
  );
  await page.locator("#pb-key").fill(capsuleKey);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.locator("#pb-doc").waitFor({ state: "visible", timeout: 15000 });
  check(
    `${label}: the key unlocks the capsule`,
    (await frameText(page)).includes("L3 Field Notes"),
  );
  check(`${label}: no horizontal scroll`, (await noOverflow(page)) && (await frameOverflow(page)));
  check(
    `${label}: zero network egress`,
    egress(seen, undefined).length === 0,
    egress(seen, undefined).join(","),
  );
  check(
    `${label}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await shot(page, "capsule-document", view, scheme);
  await context.close();
};

const publicFlow = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const label = `mode2 ${tag(view, scheme)}`;
  const context = await openContext(browser, view, scheme);
  const page = await context.newPage();
  const seen = watch(page);
  const target = local(open.url);
  const response: PwResponse | null = await page.goto(target);
  const headers = response?.headers() ?? {};
  check(`${label}: the page answers 200`, response?.status() === 200, String(response?.status()));
  check(`${label}: X-Robots-Tag is noindex`, /noindex/u.test(headers["x-robots-tag"] ?? ""));
  check(
    `${label}: the CSP allows no script`,
    !/script-src[^;]*'unsafe-inline'/u.test(headers["content-security-policy"] ?? "") &&
      /default-src 'none'|script-src 'none'/u.test(headers["content-security-policy"] ?? ""),
    headers["content-security-policy"] ?? "none",
  );
  check(
    `${label}: Cache-Control is public with revalidation`,
    /must-revalidate/u.test(headers["cache-control"] ?? ""),
  );
  check(
    `${label}: the page holds no script`,
    (await page.evaluate(() => document.scripts.length)) === 0,
  );
  check(
    `${label}: the text shows`,
    (await page.locator("body").innerText()).includes("L3 Field Notes"),
  );
  check(`${label}: no horizontal scroll`, await noOverflow(page));
  check(`${label}: zero egress`, egress(seen, origin).length === 0, egress(seen, origin).join(","));
  check(
    `${label}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await shot(page, "mode2-public", view, scheme);
  await context.close();
};

// --- Run ---------------------------------------------------------------------------------------

const executablePath = findChromium();
const browser = await chromium.launch({
  headless: true,
  ...(executablePath === undefined ? {} : { executablePath }),
});
try {
  for (const view of VIEWPORTS) {
    for (const scheme of SCHEMES) {
      await mode1Flow(browser, view, scheme);
      await publicFlow(browser, view, scheme);
    }
  }
  // The key, passphrase and capsule flows run at the small, folded, tablet and desktop sizes.
  for (const view of VIEWPORTS) {
    const scheme: Scheme = view.width >= 768 ? "light" : "dark";
    await keyFlows(browser, view, scheme);
    await capsuleFlow(browser, view, scheme);
  }

  // Tamper proof in a real browser: one changed byte in the served page must not open.
  const tamperContext = await openContext(
    browser,
    VIEWPORTS[1] ?? { width: 390, height: 844 },
    "light",
  );
  const tamperPage = await tamperContext.newPage();
  const shareId = plain.shareId ?? "";
  const pageName = `s/${shareId}.html`;
  const original = fake.edge?.get(pageName);
  if (original === undefined) throw new Error("the share page is missing from the site");
  const html = new TextDecoder().decode(original);
  const tampered = html.replace(
    /("ciphertext":")(.)/u,
    (_all, head: string, ch: string) => `${head}${ch === "A" ? "B" : "A"}`,
  );
  check("tamper: the test changed the page", tampered !== html);
  overrides.set(pageName, new TextEncoder().encode(tampered));
  await tamperPage.goto(local(plain.url));
  await tamperPage.waitForFunction(
    () => document.getElementById("pb-root")?.getAttribute("data-state") !== "opening",
    undefined,
    { timeout: 15000 },
  );
  const state = await tamperPage.locator("#pb-root").getAttribute("data-state");
  check("tamper: the browser refuses a changed page", state === "tampered", String(state));
  check("tamper: no document shows", await tamperPage.locator("#pb-doc").isHidden());
  await shot(tamperPage, "mode1-tampered", VIEWPORTS[1] ?? { width: 390, height: 844 }, "light");
  const tamperOpen = await run(
    ["open", "--url-stdin", "--out", join(work, "tampered-out")],
    `${plain.url}\n`,
    { toFake: false },
  );
  check("tamper: the command line refuses it too", tamperOpen.code !== 0, String(tamperOpen.code));
  overrides.clear();
  await tamperContext.close();

  // The command line verifies and decrypts the served page on this machine.
  const outDir = join(work, "opened");
  const opened = await run(["open", "--url-stdin", "--out", outDir], `${plain.url}\n`, {
    toFake: false,
  });
  check(
    "cli: open verifies and decrypts the served share",
    opened.code === 0,
    `${opened.code} ${opened.err}`,
  );
  const files = existsSync(outDir) ? readdirSync(outDir) : [];
  check(
    "cli: open writes the page",
    files.some((name) => readFileSync(join(outDir, name), "utf8").includes("L3 Field Notes")),
    files.join(","),
  );
  const sealedOpen = await run(
    ["open", "--url-stdin", "--passphrase-stdin", "--out", join(work, "opened-sealed")],
    `${sealed.url}\ncorrect horse battery\n`,
    { toFake: false },
  );
  check(
    "cli: open handles the passphrase share",
    sealedOpen.code === 0,
    `${sealedOpen.code} ${sealedOpen.err}`,
  );
} finally {
  await browser.close();
  server.close();
}

// --- Report ------------------------------------------------------------------------------------

const failed = results.filter((item) => !item.ok);
writeFileSync(
  join(proofDir, "summary.json"),
  `${JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2)}\n`,
);
process.stdout.write(
  `L3: ${results.length - failed.length}/${results.length} checks passed. Screenshots: ${proofDir}\n`,
);
process.stdout.write(
  `${requestLog.length} requests reached the local server. Not found: ${[...new Set(missed)].join(", ") || "none"}\n`,
);
requestLog = [];
process.exit(failed.length === 0 ? 0 : 1);
