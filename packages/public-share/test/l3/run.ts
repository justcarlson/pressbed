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
import {
  encryptEnvelope,
  generateDocKey,
  generateEd25519KeyPair,
  generateShareId,
} from "../../src/crypto.ts";
import { buildShellHtml } from "../../src/decryptor-shell.ts";
import { buildSandboxSite } from "../../src/sandbox-runner.ts";
import type { SigningKeyPair } from "../../src/crypto.ts";
import type { ArchivePayloadV1 } from "../../src/schema.ts";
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
const SOURCE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>L3 Field Notes</title>
<meta name="color-scheme" content="light dark">
<style>:root{color-scheme:light dark}body{font:17px/1.55 Georgia,serif;margin:0 auto;max-width:40em;padding:24px 20px}
@media (prefers-color-scheme:dark){body{background:#100F0F;color:#CECDC3}a{color:#4385BE}}
@media (prefers-color-scheme:light){body{background:#FFFCF0;color:#100F0F}}</style></head><body>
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
      // The `/fx/` fixtures use their own key ring, so the deployed header CSP (which pins the script
      // hash for the config ring) does not apply. Their embedded meta CSP does.
      const headers = url.pathname.startsWith("/fx/")
        ? new Map<string, string>()
        : headersFor(rules, url.pathname);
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
    scheme === "dark" ? dark === "rgb(16, 15, 15)" : dark === "rgb(255, 252, 240)",
    dark,
  );
  check(
    `${label}: the key is not in the page text or an attribute`,
    !(await page.content()).includes(new URL(plain.url).hash.slice(3)),
  );
  const published = await audit(page);
  check(`${label}: zero box-shadow`, published.shadows.length === 0, published.shadows.join(","));
  check(
    `${label}: every control is at least 44px`,
    published.small.length === 0,
    published.small.join(","),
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
  await transitionsDone(page);
  const wrongFocus = await focusStyle(page);
  check(
    `${label}: a wrong passphrase shows one red underline and no box`,
    wrongFocus.focused &&
      wrongFocus.outline === "none" &&
      wrongFocus.invalid &&
      wrongFocus.image.includes(wrongFocus.red) &&
      !wrongFocus.image.includes(wrongFocus.cyan),
    JSON.stringify(wrongFocus),
  );
  await shot(page, "mode1-wrong-passphrase", view, scheme);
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
  await page.locator("#pb-key").fill("A".repeat(43));
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.waitForFunction(() =>
    /did not work/iu.test(document.getElementById("pb-title")?.textContent ?? ""),
  );
  check(
    `${label}: a wrong key is refused offline`,
    (await page.locator("#pb-keyform").isVisible()) &&
      (await page.locator("#pb-key").inputValue()) === "",
  );
  await shot(page, "capsule-wrong-key", view, scheme);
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

// --- Kepano / Flexoki shell: signed shares built here, checked state by state -----------------

const FX_STEMS = [
  "index",
  "cryptography",
  "benchmarks",
  "threat-model",
  "key-rotation",
  "padding",
  "envelope-format",
  "browser-support",
  "faq",
  "changelog",
  "glossary",
  "appendix",
] as const;

const FX_LINKS = [
  { href: "https://stephango.com/flexoki", label: "Flexoki Color System" },
  { href: "https://developers.cloudflare.com/pages/", label: "Cloudflare Pages docs" },
  { href: "https://www.w3.org/TR/WCAG22/", label: "WCAG 2.2" },
  { href: "mailto:someone@example.org", label: "Email the author" },
] as const;

/** A document that declares `color-scheme: light dark`, so the frame can match the shell. */
const fxDoc = (
  title: string,
  index: number,
): string => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<style>:root{color-scheme:light dark}body{font:17px/1.55 Georgia,serif;max-width:40em;margin:0 auto;padding:32px 20px}
@media (prefers-color-scheme:light){body{background:#FFFCF0;color:#100F0F}}
@media (prefers-color-scheme:dark){body{background:#100F0F;color:#CECDC3}}
.w{overflow-x:auto}table{border-collapse:collapse;min-width:900px}td,th{border:1px solid #999;padding:4px 8px}</style></head>
<body><h1>${title}</h1><p>Page ${index + 1}. The first paragraph of a real document sits right under the heading, so nothing should cover it.</p>
<div class="w"><table><tr><th>Run</th><th>p50</th><th>p95</th><th>p99</th><th>Bytes</th><th>Notes on this row</th></tr>
<tr><td>baseline</td><td>12ms</td><td>31ms</td><td>48ms</td><td>4096</td><td>A wide table that must not be clipped by the shell</td></tr></table></div>
${"<p>Body text continues with enough lines to scroll the frame. </p>".repeat(30)}</body></html>`;

const fxArchive = (pages: number, links: number): ArchivePayloadV1 => ({
  format: "pb-archive-v1",
  entry: "index.html",
  pages: Object.fromEntries(
    FX_STEMS.slice(0, pages).map((stem, i) => [`${stem}.html`, fxDoc(stem, i)]),
  ),
  externalLinks: FX_LINKS.slice(0, links),
});

const FX_PASSPHRASE = "correct horse";
const fxPair = await Effect.runPromise(generateEd25519KeyPair("pb-pub-2026-q4"));
const fxStranger = await Effect.runPromise(generateEd25519KeyPair("pb-pub-2025-q1"));
const fxRing = [{ kid: fxPair.kid, publicKey: fxPair.publicKey }];
/** Name to the path and fragment that open it. */
const fxUrls = new Map<string, string>();

const makeFixture = async (
  name: string,
  archive: ArchivePayloadV1,
  options: {
    readonly passphrase?: string;
    readonly expiresAt?: string;
    readonly signer?: SigningKeyPair;
    readonly mutate?: (html: string) => string;
    readonly withKey?: boolean;
  } = {},
): Promise<void> => {
  const docKey = generateDocKey();
  const envelope = await Effect.runPromise(
    encryptEnvelope({
      archive,
      shareId: generateShareId(),
      docKey,
      passphrase: options.passphrase,
      pad: true,
      expiresAt: options.expiresAt ?? "2099-01-01T00:00:00.000Z",
      publishedAt: "2026-12-07T00:00:00.000Z",
      signer: options.signer ?? fxPair,
    }),
  );
  const html = buildShellHtml({ envelope, publicKeys: fxRing, host: "s.example.test" });
  const finished = options.mutate === undefined ? html : options.mutate(html);
  overrides.set(`fx/${name}.html`, new TextEncoder().encode(finished));
  fxUrls.set(name, `/fx/${name}.html${options.withKey === false ? "" : `#k=${docKey}`}`);
};

await makeFixture("one", fxArchive(1, 0));
await makeFixture("three", fxArchive(3, 4));
await makeFixture("twelve", fxArchive(12, 4));
await makeFixture("locked", fxArchive(3, 4), { passphrase: FX_PASSPHRASE });
await makeFixture("nokey", fxArchive(3, 4), { withKey: false });
await makeFixture("expired", fxArchive(1, 0), { expiresAt: "2026-01-06T12:00:00.000Z" });
const flipCiphertext = (html: string): string =>
  html.replace(
    /("ciphertext":")(.)/u,
    (_all, head: string, ch: string) => `${head}${ch === "A" ? "B" : "A"}`,
  );
await makeFixture("tampered", fxArchive(1, 0), { mutate: flipCiphertext });
await makeFixture("unknownkey", fxArchive(1, 0), { signer: fxStranger });
await makeFixture("malformed", fxArchive(1, 0), {
  mutate: (html) => html.replace('"fmt":"pb-e2ee-v1"', '"fmt":"pb-e2ee-v9"'),
});
await makeFixture("corrupt", fxArchive(1, 0), {
  mutate: (html) =>
    html.replace(
      '<script type="application/json" id="pb-envelope">{',
      '<script type="application/json" id="pb-envelope">{,',
    ),
});
await makeFixture("unsupported", fxArchive(1, 0));

const fxUrl = (name: string): string => `${origin}${fxUrls.get(name) ?? "/missing"}`;

/** Decode real screenshot pixels in a blank page, so theme checks read what a reader sees. */
let pixelPage: Page | undefined;
const pixelsAt = (png: Buffer, points: ReadonlyArray<readonly [number, number]>) =>
  (pixelPage as Page).evaluate(
    async ({ data, at }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const g = canvas.getContext("2d");
      if (g === null) return [];
      g.drawImage(img, 0, 0);
      return at.map(([x, y]) =>
        Array.from(g.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3)),
      );
    },
    { data: png.toString("base64"), at: points },
  );
const luma = (rgb: ReadonlyArray<number>): number =>
  ((rgb[0] ?? 0) * 0.2126 + (rgb[1] ?? 0) * 0.7152 + (rgb[2] ?? 0) * 0.0722) / 255;

const THEME_COLORS = "(prefers-color-scheme: light)=#FFFCF0,(prefers-color-scheme: dark)=#100F0F";

/** The nav and the rendered frame share one theme: no split white frame in dark mode. */
const themeParity = async (page: Page, label: string, scheme: Scheme): Promise<void> => {
  const at = await page.evaluate(() => {
    const nav = document.getElementById("pb-nav")?.getBoundingClientRect();
    const frame = document.getElementById("pb-frame")?.getBoundingClientRect();
    return {
      nav: [(nav?.left ?? 0) + 4, (nav?.top ?? 0) + 3] as const,
      frame: [(frame?.left ?? 0) + 3, (frame?.bottom ?? 0) - 6] as const,
    };
  });
  const [nav, frame] = await pixelsAt(await page.screenshot(), [at.nav, at.frame]);
  const dark = scheme === "dark";
  const fits = (rgb: ReadonlyArray<number> | undefined): boolean =>
    rgb !== undefined && (dark ? luma(rgb) < 0.2 : luma(rgb) > 0.8);
  check(`${label}: the nav pixel follows the ${scheme} scheme`, fits(nav), JSON.stringify(nav));
  check(
    `${label}: the frame pixel matches the nav`,
    fits(nav) && fits(frame),
    JSON.stringify({ nav, frame }),
  );
};

interface Audit {
  readonly state: string;
  readonly overflow: boolean;
  readonly small: ReadonlyArray<string>;
  readonly shadows: ReadonlyArray<string>;
  readonly clipped: ReadonlyArray<string>;
  readonly brand: boolean;
  readonly strip: boolean;
  readonly pager: boolean;
  readonly pagerText: string;
  readonly ext: string | null;
  readonly colo: boolean;
  readonly bg: string;
  readonly themeColor: string;
  readonly toggle: boolean;
  readonly scheme: string;
}

const audit = (page: Page): Promise<Audit> =>
  page.evaluate(() => {
    const byId = (id: string): HTMLElement | null => document.getElementById(id);
    const vis = (el: Element | null): boolean => {
      if (el === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const small: string[] = [];
    for (const el of Array.from(document.querySelectorAll("button, input, a"))) {
      if (!vis(el)) continue;
      const r = el.getBoundingClientRect();
      const icon = el.classList.contains("ib");
      if (r.height < 43.5 || (icon && r.width < 43.5)) {
        small.push(
          `${el.id || el.className || el.tagName}:${Math.round(r.width)}x${Math.round(r.height)}`,
        );
      }
    }
    const shadows = Array.from(document.querySelectorAll("*"))
      .filter((el) => getComputedStyle(el).boxShadow !== "none")
      .map((el) => el.id || el.tagName);
    const strip = byId("pb-tabs");
    const clipped = Array.from(document.querySelectorAll("#pb-tabs .tab"))
      .filter((tab) => vis(tab))
      .filter((tab) => {
        const r = tab.getBoundingClientRect();
        const s = strip?.getBoundingClientRect();
        return (
          tab.scrollWidth > tab.clientWidth + 1 ||
          r.right > (s?.right ?? 0) + 1 ||
          r.left < (s?.left ?? 0) - 1
        );
      })
      .map((tab) => tab.textContent ?? "");
    const brand = document.querySelector(".brand");
    const br = brand?.getBoundingClientRect();
    const ext = byId("pb-ext");
    return {
      state: byId("pb-root")?.getAttribute("data-state") ?? "",
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      small,
      shadows,
      clipped,
      brand: vis(brand) && (br?.left ?? -1) >= 0 && (br?.right ?? 1e9) <= innerWidth,
      strip: vis(strip),
      pager: vis(byId("pb-pager")),
      pagerText: byId("pb-pgbtn")?.textContent ?? "",
      ext: vis(ext) ? (ext?.textContent ?? "") : null,
      colo: vis(byId("pb-colo")),
      bg: getComputedStyle(document.body).backgroundColor,
      themeColor: Array.from(document.querySelectorAll('meta[name="theme-color"]'))
        .map((m) => `${m.getAttribute("media")}=${m.getAttribute("content")}`)
        .join(","),
      toggle:
        byId("pb-theme") !== null || document.querySelector(".i-sun,.i-moon,[data-theme]") !== null,
      scheme: getComputedStyle(document.documentElement).colorScheme,
    };
  });

interface Panel {
  readonly open: boolean;
  readonly within: boolean;
  readonly docked: boolean;
  readonly overlapsFrame: boolean;
  readonly scrim: boolean;
  readonly modal: string | null;
  readonly section: string | null;
  readonly tabs: ReadonlyArray<string>;
  readonly top: number;
  readonly pagerBottom: number;
  readonly focus: string;
}

const panelState = (page: Page): Promise<Panel> =>
  page.evaluate(() => {
    const drawer = document.getElementById("pb-drawer") as HTMLElement;
    const frame = document.getElementById("pb-frame") as HTMLElement;
    const scrim = document.getElementById("pb-scrim") as HTMLElement;
    const pager = document.getElementById("pb-pager") as HTMLElement;
    const dr = drawer.getBoundingClientRect();
    const fr = frame.getBoundingClientRect();
    const tabs = Array.from(document.querySelectorAll("#pb-ptabs [role=tab]"));
    const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
    return {
      open: !drawer.hidden,
      within: dr.left >= -1 && dr.right <= innerWidth + 1 && dr.bottom <= innerHeight + 1,
      docked: getComputedStyle(drawer).position === "static",
      overlapsFrame: dr.left < fr.right - 1 && fr.width > 0,
      scrim: !scrim.hidden && getComputedStyle(scrim).display !== "none",
      modal: drawer.getAttribute("aria-modal"),
      section: selected?.id ?? null,
      tabs: tabs.filter((tab) => !(tab as HTMLElement).hidden).map((tab) => tab.textContent ?? ""),
      top: dr.top,
      pagerBottom: pager.getBoundingClientRect().bottom,
      focus: document.activeElement?.id ?? "",
    };
  });

interface Focus {
  readonly focused: boolean;
  readonly invalid: boolean;
  readonly outline: string;
  readonly border: string;
  readonly image: string;
  readonly cyan: string;
  readonly red: string;
}

/** Wait for the 100ms border transition, so a colour is read after it ends and not in between. */
const transitionsDone = (page: Page): Promise<unknown> =>
  page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));

/** The focused input: no outline box; the underline is the only indicator. */
const focusStyle = (page: Page): Promise<Focus> =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const style = getComputedStyle(el);
    const probe = (name: string): string => {
      const swatch = document.createElement("i");
      swatch.style.color = `var(${name})`;
      document.body.appendChild(swatch);
      const color = getComputedStyle(swatch).color;
      swatch.remove();
      return color;
    };
    return {
      focused: el.classList.contains("u-input"),
      invalid: el.getAttribute("aria-invalid") === "true",
      outline: style.outlineStyle,
      border: style.borderBottomColor,
      image: style.backgroundImage,
      cyan: probe("--cy"),
      red: probe("--re"),
    };
  });

interface Row {
  readonly k: string;
  readonly v: string;
  readonly lines: number;
  readonly dtLines: number;
}

/** Colophon: one hairline above the first row, split Cipher and KDF rows, no value wraps in the dock. */
const colophonCheck = async (
  page: Page,
  label: string,
  view: Viewport,
  scheme: Scheme,
  shotName: string,
  locked: boolean,
): Promise<void> => {
  const c = await page.evaluate(() => {
    const dl = document.getElementById("pb-props") as HTMLElement;
    const rows = Array.from(dl.querySelectorAll("dt")).map((dt) => {
      const dd = dt.nextElementSibling as HTMLElement;
      const lh = parseFloat(getComputedStyle(dd).lineHeight);
      const lines = (el: HTMLElement): number =>
        Math.round(
          (el.getBoundingClientRect().height - parseFloat(getComputedStyle(el).paddingTop) * 2) /
            lh,
        );
      return {
        k: dt.textContent ?? "",
        v: dd.textContent ?? "",
        lines: lines(dd),
        dtLines: lines(dt),
      };
    });
    const first = dl.querySelector("dt") as HTMLElement;
    const firstDd = dl.querySelector("dd") as HTMLElement;
    return {
      rows,
      firstBorder: `${getComputedStyle(first).borderTopWidth}/${getComputedStyle(firstDd).borderTopWidth}`,
      note: document.querySelector("#pb-s-colo .note")?.textContent ?? "",
      width: Math.round(
        (document.getElementById("pb-drawer") as HTMLElement).getBoundingClientRect().width,
      ),
    };
  });
  const get = (k: string): string | undefined => c.rows.find((row: Row) => row.k === k)?.v;
  check(`${label}: the Colophon has one top hairline`, c.firstBorder === "0px/0px", c.firstBorder);
  check(
    `${label}: the Colophon has a Cipher row`,
    get("Cipher") === "AES-256-GCM",
    get("Cipher") ?? "",
  );
  check(
    `${label}: the Colophon has a KDF row`,
    get("KDF") === (locked ? "HKDF-SHA256 · PBKDF2" : "HKDF-SHA256"),
    get("KDF") ?? "",
  );
  check(
    `${label}: the Colophon note is exact`,
    c.note === "Checked on this device before decryption. This page never sends the key anywhere.",
    c.note,
  );
  if (view.width >= 1120) {
    const wrapped = c.rows
      .filter((row: Row) => row.lines > 1 || row.dtLines > 1)
      .map((row: Row) => `${row.k}=${row.v}`);
    check(
      `${label}: the docked Colophon is ${c.width}px with no mid-token wrap`,
      c.width === 300 && wrapped.length === 0,
      wrapped.join(","),
    );
    await shot(page, shotName, view, scheme);
  }
};

const settle = (page: Page): Promise<unknown> =>
  page.waitForFunction(
    () => document.getElementById("pb-root")?.getAttribute("data-state") !== "opening",
    undefined,
    { timeout: 15000 },
  );

const ready = async (page: Page, name: string): Promise<void> => {
  await page.goto(fxUrl(name));
  await page.waitForFunction(
    () => document.getElementById("pb-root")?.getAttribute("data-state") === "ready",
    undefined,
    { timeout: 15000 },
  );
  await page.waitForTimeout(80);
};

const kepanoShares = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const context = await browser.newContext({
    viewport: view,
    colorScheme: scheme,
    deviceScaleFactor: 1,
    hasTouch: view.width < 768,
  });
  const page = await context.newPage();
  const seen = watch(page);
  const docked = view.width >= 1120;
  const compact = view.width <= 600;
  for (const name of ["one", "three", "twelve"] as const) {
    await ready(page, name);
    const a = await audit(page);
    const label = `kepano ${name} ${tag(view, scheme)}`;
    check(`${label}: no horizontal overflow`, !a.overflow);
    check(`${label}: the Pressbed wordmark shows`, a.brand);
    check(`${label}: every control is at least 44px`, a.small.length === 0, a.small.join(","));
    check(`${label}: zero box-shadow`, a.shadows.length === 0, a.shadows.join(","));
    check(`${label}: the page tabs are not clipped`, a.clipped.length === 0, a.clipped.join(","));
    check(
      `${label}: the body is Flexoki ${scheme}`,
      a.bg === (scheme === "dark" ? "rgb(16, 15, 15)" : "rgb(255, 252, 240)"),
      a.bg,
    );
    check(`${label}: no theme toggle`, !a.toggle);
    check(`${label}: the scheme follows the OS`, a.scheme === "light dark", a.scheme);
    check(`${label}: theme-color metas are Flexoki`, a.themeColor === THEME_COLORS, a.themeColor);
    check(`${label}: Colophon is reachable`, a.colo);
    if (name === "one") {
      check(`${label}: one page has no strip and no pager`, !a.strip && !a.pager);
      check(`${label}: no links hides Links`, a.ext === null);
    }
    if (name === "three") {
      check(
        `${label}: three pages use the ${compact ? "compact pager" : "hairline tabs"}`,
        compact ? a.pager && !a.strip : a.strip && !a.pager,
        JSON.stringify({ strip: a.strip, pager: a.pager }),
      );
      if (compact) {
        check(
          `${label}: the pager reads index · 1/3`,
          /^index\s*·\s*1\/3$/u.test(a.pagerText.trim()),
          a.pagerText,
        );
      }
      check(`${label}: Links shows four`, a.ext === "Links 4", String(a.ext));
    }
    if (name === "twelve") {
      check(
        `${label}: twelve pages use the compact pager`,
        a.pager && !a.strip,
        JSON.stringify({ strip: a.strip, pager: a.pager }),
      );
      check(`${label}: the pager reads index · 1/12`, /1\/12/u.test(a.pagerText), a.pagerText);
    }
    await themeParity(page, label, scheme);
    await shot(page, `kepano-${name}`, view, scheme);

    // The panel opens from Links, or from Colophon when there are no links.
    const opener = name === "one" ? "#pb-colo" : "#pb-ext";
    await page.click(opener);
    let p = await panelState(page);
    check(`${label}: the panel opens`, p.open);
    check(`${label}: the panel fits the viewport`, p.within);
    check(
      `${label}: the panel opens on ${name === "one" ? "Colophon" : "Links"}`,
      p.section === (name === "one" ? "pb-pt-colo" : "pb-pt-links"),
      String(p.section),
    );
    if (docked) {
      check(
        `${label}: the panel is docked, with no scrim and no overlap`,
        p.docked && !p.scrim && !p.overlapsFrame && p.modal === "false",
        JSON.stringify(p),
      );
    } else {
      check(
        `${label}: the panel is a modal sheet with a scrim`,
        !p.docked && p.scrim && p.modal === "true",
        JSON.stringify(p),
      );
    }
    const inPanel = await audit(page);
    check(
      `${label}: panel controls are at least 44px`,
      inPanel.small.length === 0,
      inPanel.small.join(","),
    );
    if (name !== "one") {
      const hrefs = await page
        .locator("#pb-links a")
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
      check(
        `${label}: the links list holds the four links`,
        hrefs.length === 4 && hrefs.includes("https://stephango.com/flexoki"),
        hrefs.join(","),
      );
      check(
        `${label}: the links list is an ordered list`,
        (await page.locator("#pb-links").evaluate((node) => node.tagName)) === "OL",
      );
    }
    await shot(page, `kepano-${name}-panel`, view, scheme);

    // Escape closes the sheet and returns focus to the button that opened it.
    await page.keyboard.press("Escape");
    p = await panelState(page);
    check(`${label}: Escape closes the panel`, !p.open);
    check(
      `${label}: the opener says it is collapsed`,
      (await page.getAttribute(opener, "aria-expanded")) === "false",
    );
    check(`${label}: Escape returns focus to the opener`, p.focus === opener.slice(1), p.focus);

    // The close button returns focus too.
    await page.click(opener);
    await page.click("#pb-close");
    p = await panelState(page);
    check(`${label}: the close button closes the panel`, !p.open);
    check(
      `${label}: the close button returns focus to the opener`,
      p.focus === opener.slice(1),
      p.focus,
    );

    if (name === "one") continue;

    await page.click("#pb-colo");
    p = await panelState(page);
    check(`${label}: Colophon opens its own section`, p.section === "pb-pt-colo");
    if (name === "three") {
      await colophonCheck(page, label, view, scheme, "kepano-colophon", false);
    }
    if (name === "twelve" || compact) {
      await page.click("#pb-close");
      await page.click("#pb-pgbtn");
      p = await panelState(page);
      check(
        `${label}: the pager opens the page list`,
        p.section === "pb-pt-pages" && (p.tabs[0] ?? "").startsWith("Pages"),
        JSON.stringify(p.tabs),
      );
      await shot(page, `kepano-${name}-pages`, view, scheme);
      if (compact && view.height > view.width) {
        check(
          `${label}: the sheet clears the pager row by 8px`,
          p.top >= p.pagerBottom + 8,
          JSON.stringify({ top: p.top, pager: p.pagerBottom }),
        );
      }
      await page.click("#pb-pagelist li:nth-child(2) button");
      const second = await page.textContent("#pb-pgbtn");
      check(`${label}: the page list picks page 2`, (second ?? "").includes("2/"), second ?? "");
      if ((await panelState(page)).open) await page.click("#pb-close");
      await page.click("#pb-next");
      const third = await page.textContent("#pb-pgbtn");
      check(`${label}: next goes to page 3`, (third ?? "").includes("3/"), third ?? "");
      await page.click("#pb-prev");
      const back = await page.textContent("#pb-pgbtn");
      check(`${label}: previous goes back to page 2`, (back ?? "").includes("2/"), back ?? "");
    } else {
      await page.click("#pb-close");
      await page.click("#pb-tabs [data-page='benchmarks.html']");
      check(
        `${label}: a hairline tab selects its page`,
        (await page.getAttribute("#pb-tabs [data-page='benchmarks.html']", "aria-selected")) ===
          "true",
      );
    }
  }
  check(
    `kepano shares ${tag(view, scheme)}: zero egress`,
    egress(seen, origin).length === 0,
    egress(seen, origin).join(","),
  );
  check(
    `kepano shares ${tag(view, scheme)}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await context.close();
};

const STATE_FOR: Readonly<Record<string, string>> = {
  expired: "expired",
  tampered: "tampered",
  unknownkey: "tampered",
  nokey: "key-entry",
  locked: "passphrase",
  malformed: "malformed",
  corrupt: "malformed",
};
const MISMATCH_COPY =
  "Do not trust it. Its signature does not match, so it may have been changed after it was published. Nothing was decrypted.";
const UNKNOWN_KEY_COPY =
  "Do not trust it. It is signed with a key this page does not know, so it could not be checked. Nothing was decrypted.";

const kepanoStates = async (browser: Browser, view: Viewport, scheme: Scheme): Promise<void> => {
  const context = await browser.newContext({
    viewport: view,
    colorScheme: scheme,
    deviceScaleFactor: 1,
    hasTouch: view.width < 768,
  });
  const page = await context.newPage();
  const seen = watch(page);
  const suffix = tag(view, scheme);
  for (const name of Object.keys(STATE_FOR)) {
    await page.goto(fxUrl(name));
    await settle(page);
    const a = await audit(page);
    const label = `kepano ${name} ${suffix}`;
    check(`${label}: no horizontal overflow`, !a.overflow);
    check(`${label}: every control is at least 44px`, a.small.length === 0, a.small.join(","));
    check(`${label}: the wordmark shows`, a.brand);
    check(`${label}: zero box-shadow`, a.shadows.length === 0, a.shadows.join(","));
    check(
      `${label}: the body is Flexoki ${scheme}`,
      a.bg === (scheme === "dark" ? "rgb(16, 15, 15)" : "rgb(255, 252, 240)"),
      a.bg,
    );
    check(`${label}: the state is ${STATE_FOR[name]}`, a.state === STATE_FOR[name], a.state);
    const msg = (await page.textContent("#pb-msg")) ?? "";
    if (name === "tampered") check(`${label}: the mismatch copy`, msg === MISMATCH_COPY, msg);
    if (name === "unknownkey") {
      check(`${label}: the unknown-key copy is distinct`, msg === UNKNOWN_KEY_COPY, msg);
    }
    if (name === "malformed" || name === "corrupt") {
      check(
        `${label}: the damaged title`,
        (await page.textContent("#pb-title")) === "This document is damaged",
      );
    }
    if (name === "locked" || name === "nokey") {
      const f = await focusStyle(page);
      check(
        `${label}: the autofocused input has an underline and no box`,
        f.focused && f.outline === "none" && f.image.includes(f.cyan),
        JSON.stringify(f),
      );
    }
    await shot(page, `kepano-${name}`, view, scheme);
  }

  // This browser has no Ed25519 in WebCrypto: the shell says so.
  const unsupported = await context.newPage();
  await unsupported.addInitScript(() => {
    const importKey = crypto.subtle.importKey.bind(crypto.subtle) as (
      ...args: unknown[]
    ) => Promise<CryptoKey>;
    Reflect.set(crypto.subtle, "importKey", async (...args: unknown[]) => {
      const algorithm = args[2];
      const name =
        typeof algorithm === "object" && algorithm !== null
          ? Reflect.get(algorithm, "name")
          : algorithm;
      if (name === "Ed25519") {
        throw new DOMException("Algorithm: Unrecognized name", "NotSupportedError");
      }
      return importKey(...args);
    });
  });
  await unsupported.goto(fxUrl("unsupported"));
  await settle(unsupported);
  const u = await audit(unsupported);
  check(
    `kepano unsupported ${suffix}: the state is unsupported`,
    u.state === "unsupported",
    u.state,
  );
  check(`kepano unsupported ${suffix}: no horizontal overflow`, !u.overflow);
  await unsupported.close();

  // A wrong key is refused and the key box is cleared.
  await page.goto(fxUrl("nokey"));
  await page.waitForSelector("#pb-keyform:not([hidden])");
  await page.fill("#pb-key", "A".repeat(43));
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.waitForFunction(() =>
    /did not work/iu.test(document.getElementById("pb-title")?.textContent ?? ""),
  );
  check(
    `kepano wrong key ${suffix}: the key form stays`,
    await page.locator("#pb-keyform").isVisible(),
  );
  check(
    `kepano wrong key ${suffix}: the key box is cleared`,
    (await page.locator("#pb-key").inputValue()) === "",
  );
  await shot(page, "kepano-wrongkey", view, scheme);

  // A wrong passphrase: one red underline and no box. A right one opens the document.
  await page.goto(fxUrl("locked"));
  await page.waitForSelector("#pb-pass:not([hidden])");
  await page.fill("#pb-pw", "wrong");
  await page.getByRole("button", { name: "Open" }).click();
  await page.waitForFunction(() =>
    /did not work/iu.test(document.getElementById("pb-msg")?.textContent ?? ""),
  );
  await transitionsDone(page);
  const wf = await focusStyle(page);
  check(
    `kepano wrong passphrase ${suffix}: a single red underline and no box`,
    wf.focused &&
      wf.outline === "none" &&
      wf.invalid &&
      wf.border === wf.red &&
      wf.image.includes(wf.red) &&
      !wf.image.includes(wf.cyan),
    JSON.stringify(wf),
  );
  await shot(page, "kepano-wrongpass", view, scheme);
  await page.fill("#pb-pw", FX_PASSPHRASE);
  await page.getByRole("button", { name: "Open" }).click();
  await page.waitForFunction(
    () => document.getElementById("pb-root")?.getAttribute("data-state") === "ready",
    undefined,
    { timeout: 15000 },
  );
  await shot(page, "kepano-unlocked", view, scheme);
  await page.click("#pb-colo");
  await colophonCheck(
    page,
    `kepano locked ${suffix}`,
    view,
    scheme,
    "kepano-locked-colophon",
    true,
  );

  check(
    `kepano states ${suffix}: zero egress`,
    egress(seen, origin).length === 0,
    egress(seen, origin).join(","),
  );
  check(
    `kepano states ${suffix}: zero console errors`,
    realErrors(seen).length === 0,
    realErrors(seen).join(" | "),
  );
  await context.close();
};

/** No JavaScript: the page says so plainly, after a quiet moment. */
const noScriptFlow = async (browser: Browser): Promise<void> => {
  const view: Viewport = { width: 390, height: 844 };
  const context = await browser.newContext({ viewport: view, javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(fxUrl("three"));
  const status = (): Promise<string> =>
    page.evaluate(
      () => getComputedStyle(document.getElementById("pb-status") as HTMLElement).visibility,
    );
  const early = await status();
  await page.waitForTimeout(1700);
  const late = await status();
  check(
    "kepano no-js: quiet first, then it explains",
    early === "hidden" && late === "visible",
    `${early}->${late}`,
  );
  check(
    "kepano no-js: the heading is honest",
    (await page.textContent("#pb-title")) === "This document needs JavaScript",
  );
  check("kepano no-js: no horizontal overflow", await noOverflow(page));
  await shot(page, "kepano-nojs", view, "light");
  await context.close();
};

const sandboxFlow = async (browser: Browser): Promise<void> => {
  // Two distinct origins: main share host on 127.0.0.1, stateless sandbox runner on localhost.
  const sbWork = mkdtempSync(join(tmpdir(), "pb-l3-sandbox-"));
  const sbFake = new FakePages();
  let mainOrigin = "";
  let sandboxOrigin = "";
  let mainHeaders: ReadonlyArray<HeaderRule> = [];
  const sandboxSite = new Map<string, Uint8Array>();
  let sandboxHeaders: ReadonlyArray<HeaderRule> = [];
  const sandboxRequests: string[] = [];

  const toBytes = (v: string | Uint8Array): Uint8Array =>
    typeof v === "string" ? new TextEncoder().encode(v) : v;

  const mainSrv: Server = await new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const site = sbFake.edge ?? new Map<string, Uint8Array>();
      const url = new URL(req.url ?? "/", "http://local.test");
      const clean = url.pathname.replace(/\/$/u, "");
      const candidates = [
        url.pathname.slice(1),
        `${clean.slice(1)}.html`,
        `${clean.slice(1)}/index.html`,
      ];
      const found = candidates.find((name) => name !== "" && site.has(name));
      const hdrs = headersFor(mainHeaders, url.pathname);
      if (found === undefined) {
        res.writeHead(404, { ...Object.fromEntries(hdrs), "content-type": MIME[".html"] ?? "" });
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        ...Object.fromEntries(hdrs),
        "content-type": MIME[extname(found)] ?? "application/octet-stream",
      });
      res.end(site.get(found));
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });

  const sandboxSrv: Server = await new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://local.test");
      sandboxRequests.push(url.pathname);
      const key = url.pathname.slice(1);
      const hdrs = headersFor(sandboxHeaders, url.pathname);
      const body = sandboxSite.get(key) ?? sandboxSite.get(`${key}.html`);
      if (body === undefined) {
        res.writeHead(404, { ...Object.fromEntries(hdrs), "content-type": MIME[".html"] ?? "" });
        res.end("not found");
        return;
      }
      const ext = extname(sandboxSite.has(key) ? key : `${key}.html`);
      res.writeHead(200, {
        ...Object.fromEntries(hdrs),
        "content-type": MIME[ext] ?? "application/octet-stream",
      });
      res.end(body);
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });

  try {
    const mainAddr = mainSrv.address();
    const sbAddr = sandboxSrv.address();
    if (
      mainAddr === null ||
      typeof mainAddr === "string" ||
      sbAddr === null ||
      typeof sbAddr === "string"
    ) {
      throw new Error("sandbox test servers have no port");
    }
    mainOrigin = `http://127.0.0.1:${mainAddr.port}`;
    sandboxOrigin = `http://localhost:${sbAddr.port}`;

    const builtSandbox = buildSandboxSite([mainOrigin]);
    sandboxHeaders = parseHeaders(String(builtSandbox.get("_headers") ?? ""));
    for (const [k, v] of builtSandbox) {
      if (k !== "_headers") sandboxSite.set(k, toBytes(v));
    }

    writeFileSync(join(sbWork, "signing-k1.pem"), keys.privateKeyPem, { mode: 0o600 });
    const sbConfig = join(sbWork, "config.json");
    writeFileSync(
      sbConfig,
      JSON.stringify({
        hosts: { s: `127.0.0.1:${mainAddr.port}`, share: `127.0.0.1:${mainAddr.port}` },
        sandboxOrigin,
        publicKeys: [{ kid: "k1", publicKey: keys.publicKey }],
        signing: { kid: "k1", keyFile: "signing-k1.pem" },
        cloudflare: { accountId: "acct", project: "proj" },
      }),
    );

    const interactiveDir = join(sbWork, "bundle");
    mkdirSync(interactiveDir, { recursive: true });
    writeFileSync(
      join(interactiveDir, "index.html"),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" media="(prefers-color-scheme: light)" content="#FAF7F2"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151412"><title>Interactive L3</title><style>body{margin:0;padding:16px;font:16px/1.4 system-ui;background:#FAF7F2;color:#111}@media(prefers-color-scheme:dark){body{background:#151412;color:#eee}}canvas{display:block;border:1px solid #888}</style></head><body><h1>Interactive L3</h1><canvas id="chart" width="120" height="40"></canvas><button id="inc" type="button">Count: 0</button><p><a id="next-page" href="static-notes.html">Static Notes</a> <a id="ext-link" href="https://example.org/ref">External</a> <a id="jump-end" href="#end-sec">Jump</a></p><pre id="probes"></pre><div style="height:1000px"></div><h2 id="end-sec">End</h2><script type="application/json" id="cfg">{"step":5}</script><script>(function(){var cfg=JSON.parse(document.getElementById("cfg").textContent);var n=0;var btn=document.getElementById("inc");btn.addEventListener("click",function(){n+=cfg.step;btn.textContent="Count: "+n;});var c=document.getElementById("chart");var ctx=c.getContext("2d");ctx.fillStyle="#24837B";ctx.fillRect(0,0,120,40);var probes={origin:window.origin,localStorage:"ok",cookie:"ok",parentLoc:"ok",hasKeyInHash:location.hash.indexOf("k=")!==-1,fetchBlocked:false};try{window.localStorage.setItem("x","1");}catch(e){probes.localStorage="blocked";}try{document.cookie="a=1";if(document.cookie!=="")probes.cookie="leaked";else probes.cookie="blocked";}catch(e){probes.cookie="blocked";}try{var _h=window.parent.location.href;probes.parentLoc="leaked";}catch(e){probes.parentLoc="blocked";}Promise.resolve().then(function(){return fetch("https://example.org/blocked").then(function(){probes.fetchBlocked=false;},function(){probes.fetchBlocked=true;});}).then(function(){document.getElementById("probes").textContent=JSON.stringify(probes);});})();</script></body></html>`,
    );
    writeFileSync(
      join(interactiveDir, "static-notes.html"),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Static Sibling</title></head><body><h1>Static Sibling</h1><p>No scripts here.</p></body></html>`,
    );

    const sbEnv: Record<string, string> = {
      CF_PAGES_API_TOKEN: "tok",
      PRESSBED_PUBLIC_CF_API_BASE: "https://api.test/client/v4",
      PRESSBED_PUBLIC_STATE_DIR: join(sbWork, "state"),
    };
    const runSb = async (
      args: ReadonlyArray<string>,
    ): Promise<{ code: number; out: string; err: string }> => {
      let out = "";
      let err = "";
      const code = await main([...args, "--config", sbConfig], sbEnv, {
        out: (t) => {
          out += t;
        },
        err: (t) => {
          err += t;
        },
        readStdin: () => Promise.resolve(""),
        now: () => new Date("2026-12-08T12:00:00.000Z"),
        httpClient: sbFake.client,
      });
      return { code, out, err };
    };

    const pubRes = await runSb([
      "publish-public",
      interactiveDir,
      "--public",
      "--slug",
      "interactive",
      APPROVE,
      "--json",
    ]);
    check("sandbox: Mode 2 interactive publishes cleanly", pubRes.code === 0, pubRes.err);
    const e2eeRes = await runSb(["publish-public", interactiveDir, APPROVE, "--json"]);
    check("sandbox: Mode 1 interactive publishes cleanly", e2eeRes.code === 0, e2eeRes.err);
    const e2eeJson = jsonOf<{ url: string }>(e2eeRes.out);
    mainHeaders = parseHeaders((await sbFake.headersFile?.text()) ?? "");

    const view = { width: 390, height: 844 };
    const ctx = await browser.newContext({ viewport: view, colorScheme: "dark" });
    const page = await ctx.newPage();
    const externalReqs: string[] = [];
    page.on("request", (req) => {
      const u = req.url();
      if (
        u !== "https://example.org/blocked" &&
        !u.startsWith(mainOrigin) &&
        !u.startsWith(sandboxOrigin) &&
        !u.startsWith("about:") &&
        !u.startsWith("data:")
      ) {
        externalReqs.push(u);
      }
    });
    page.on("response", (res) => {
      const u = res.url();
      if (u === "https://example.org/blocked") externalReqs.push(`answered:${u}`);
    });

    // 1. Mode 2 Public interactive page
    const resp = await page.goto(`${mainOrigin}/p/interactive/`);
    const pCsp = resp?.headers()["content-security-policy"] ?? "";
    check(
      "sandbox Mode 2: parent CSP pins script hash with no unsafe-inline",
      !/script-src[^;]*'unsafe-inline'/u.test(pCsp) && /script-src 'sha256-/u.test(pCsp),
      pCsp,
    );
    check(
      "sandbox Mode 2: parent CSP restricts frame-src to sandbox origin",
      pCsp.includes(`frame-src ${sandboxOrigin}`),
      pCsp,
    );

    const frame = page.frameLocator("#pb-sandbox");
    await frame.locator("#probes").waitFor({ state: "visible", timeout: 10000 });
    await page.waitForFunction(
      () => {
        const f = document.getElementById("pb-sandbox") as HTMLIFrameElement | null;
        return f !== null;
      },
      undefined,
      { timeout: 10000 },
    );
    await frame.locator("#inc").click();
    check(
      "sandbox Mode 2: embedded JS runs and handles clicks",
      (await frame.locator("#inc").textContent()) === "Count: 5",
      String(await frame.locator("#inc").textContent()),
    );
    const probesText = await frame.locator("#probes").evaluate(async (el) => {
      for (let i = 0; i < 40 && !el.textContent; i++) await new Promise((r) => setTimeout(r, 50));
      return el.textContent ?? "";
    });
    const probes = jsonOf<{
      origin: string;
      localStorage: string;
      cookie: string;
      parentLoc: string;
      fetchBlocked: boolean;
    }>(probesText || "{}");
    check("sandbox Mode 2: opaque null origin", probes.origin === "null", probesText);
    check("sandbox Mode 2: localStorage blocked", probes.localStorage === "blocked", probesText);
    check("sandbox Mode 2: document.cookie blocked", probes.cookie === "blocked", probesText);
    check("sandbox Mode 2: parent.location blocked", probes.parentLoc === "blocked", probesText);
    check("sandbox Mode 2: outbound fetch blocked", probes.fetchBlocked === true, probesText);
    check(
      "sandbox Mode 2: external link gets target=_blank rel=noopener noreferrer",
      (await frame.locator("#ext-link").getAttribute("target")) === "_blank" &&
        (await frame.locator("#ext-link").getAttribute("rel")) === "noopener noreferrer",
    );
    check("sandbox Mode 2: no horizontal overflow", await noOverflow(page));
    const edgeCheck = await page.evaluate(() => {
      const edge = document.getElementById("pb-edge");
      const sandbox = document.getElementById("pb-sandbox");
      if (edge === null || sandbox === null) return null;
      const edgeRect = edge.getBoundingClientRect();
      const boxRect = sandbox.getBoundingClientRect();
      const cs = getComputedStyle(edge);
      return {
        position: cs.position,
        pointerEvents: cs.pointerEvents,
        bg: cs.backgroundColor,
        top: edgeRect.top,
        height: edgeRect.height,
        width: edgeRect.width,
        vw: document.documentElement.clientWidth,
        iframeTop: boxRect.top,
        edgeBottom: edgeRect.bottom,
      };
    });
    check(
      "sandbox Mode 2: opaque fixed top edge sentinel sits above iframe without overlap",
      edgeCheck !== null &&
        edgeCheck.position === "fixed" &&
        edgeCheck.pointerEvents === "none" &&
        edgeCheck.top === 0 &&
        edgeCheck.height >= 5 &&
        edgeCheck.width >= edgeCheck.vw - 1 &&
        edgeCheck.bg !== "rgba(0, 0, 0, 0)" &&
        edgeCheck.iframeTop >= edgeCheck.edgeBottom - 0.5,
      JSON.stringify(edgeCheck),
    );
    await shot(page, "sandbox-mode2-interactive", view, "dark");

    // Multi-page internal navigation from scripted page -> static sibling page
    await Promise.all([
      page.waitForURL(`${mainOrigin}/p/interactive/static-notes`),
      frame.locator("#next-page").click(),
    ]);
    check(
      "sandbox Mode 2: internal nav reaches static sibling without sandbox iframe",
      (await page.locator("h1").textContent()) === "Static Sibling" &&
        (await page.locator("#pb-sandbox").count()) === 0,
    );

    // 2. Mode 1 E2EE interactive page
    const e2eeUrl = new URL(e2eeJson.url);
    await page.goto(`${mainOrigin}${e2eeUrl.pathname}${e2eeUrl.hash}`);
    await page.waitForFunction(
      () => document.getElementById("pb-root")?.getAttribute("data-state") === "ready",
      undefined,
      { timeout: 15000 },
    );
    const e2eeFrame = page.frameLocator("#pb-frame");
    await e2eeFrame.locator("#inc").waitFor({ state: "visible", timeout: 10000 });
    await e2eeFrame.locator("#inc").click();
    check(
      "sandbox Mode 1: embedded JS runs after E2EE decryption",
      (await e2eeFrame.locator("#inc").textContent()) === "Count: 5",
      String(await e2eeFrame.locator("#inc").textContent()),
    );
    const e2eeProbesText = await e2eeFrame.locator("#probes").evaluate(async (el) => {
      for (let i = 0; i < 40 && !el.textContent; i++) await new Promise((r) => setTimeout(r, 50));
      return el.textContent ?? "";
    });
    const e2eeProbes = jsonOf<{
      origin: string;
      localStorage: string;
      parentLoc: string;
      hasKeyInHash: boolean;
      fetchBlocked: boolean;
    }>(e2eeProbesText || "{}");
    check("sandbox Mode 1: opaque null origin", e2eeProbes.origin === "null", e2eeProbesText);
    check(
      "sandbox Mode 1: localStorage blocked",
      e2eeProbes.localStorage === "blocked",
      e2eeProbesText,
    );
    check(
      "sandbox Mode 1: parent.location blocked",
      e2eeProbes.parentLoc === "blocked",
      e2eeProbesText,
    );
    check(
      "sandbox Mode 1: decryption key #k never reaches iframe",
      e2eeProbes.hasKeyInHash === false,
      e2eeProbesText,
    );
    check(
      "sandbox Mode 1: outbound fetch blocked",
      e2eeProbes.fetchBlocked === true,
      e2eeProbesText,
    );
    const navCheck = await page.evaluate(() => {
      const nav = document.getElementById("pb-nav");
      if (nav === null) return null;
      const cs = getComputedStyle(nav);
      const r = nav.getBoundingClientRect();
      return {
        position: cs.position,
        top: r.top,
        bg: cs.backgroundColor,
        width: r.width,
        vw: document.documentElement.clientWidth,
      };
    });
    check(
      "sandbox Mode 1: top nav is sticky and opaque for Safari edge sampling",
      navCheck !== null &&
        navCheck.position === "sticky" &&
        navCheck.top === 0 &&
        navCheck.width >= navCheck.vw - 1 &&
        navCheck.bg !== "rgba(0, 0, 0, 0)",
      JSON.stringify(navCheck),
    );

    // Switch to static page 2 in Mode 1 and confirm frame drops back to sandbox=""
    await page.locator("#pb-next").click();
    await page.waitForFunction(
      () => document.getElementById("pb-frame")?.getAttribute("sandbox") === "",
      undefined,
      { timeout: 5000 },
    );
    check(
      "sandbox Mode 1: switching to static page restores empty sandbox",
      (await page.locator("#pb-frame").getAttribute("sandbox")) === "" &&
        (await page.frameLocator("#pb-frame").locator("h1").textContent()) === "Static Sibling",
    );
    check(
      "sandbox: zero external egress across Mode 1 and Mode 2",
      externalReqs.length === 0,
      externalReqs.join(","),
    );
    check(
      "sandbox: runner served from separate sandbox origin",
      sandboxRequests.includes("/v1/sandbox"),
    );

    // Direct top-level visit to /v1/sandbox stays blank.
    const directResp = await page.goto(`${sandboxOrigin}/v1/sandbox`);
    const sbCsp = directResp?.headers()["content-security-policy"] ?? "";
    check(
      "sandbox: runner HTTP header enforces opaque sandbox and frame-ancestors",
      sbCsp.includes("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox") &&
        !sbCsp.includes("allow-same-origin") &&
        sbCsp.includes(`frame-ancestors ${mainOrigin}`),
      sbCsp,
    );
    check(
      "sandbox: direct visit renders empty body",
      (await page.locator("body").innerText()).trim() === "",
    );

    await ctx.close();
  } finally {
    mainSrv.close();
    sandboxSrv.close();
  }
};

// --- Run ---------------------------------------------------------------------------------------

const executablePath = findChromium();
const browser = await chromium.launch({
  headless: true,
  ...(executablePath === undefined ? {} : { executablePath }),
});
try {
  pixelPage = await (await browser.newContext()).newPage();
  for (const view of VIEWPORTS) {
    for (const scheme of SCHEMES) {
      await mode1Flow(browser, view, scheme);
      await publicFlow(browser, view, scheme);
      await kepanoShares(browser, view, scheme);
      await kepanoStates(browser, view, scheme);
    }
  }
  await noScriptFlow(browser);
  await sandboxFlow(browser);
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
