/* oxlint-disable typescript/no-explicit-any -- the tests read many JSON and page shapes */
/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor, executor/no-unknown-error-message, executor/no-json-parse, executor/no-double-cast, executor/no-redundant-primitive-cast, eslint/max-nested-callbacks -- a browser-driven test edge: polling loops throw a timeout, Playwright hands over untyped page values, and the layer, test, scope and page callbacks nest by design */
/**
 * Suite 6 of the W12B end-to-end tests: the design canvas, the slides deck and the whiteboard,
 * each driven by a real person in a real Chromium inside the viewer frame (`/f/<ref>`), with an
 * agent that writes through the API and the `pressbed` command at the same time. One server with
 * the site listener on serves every test; each test makes its own artifact. Every account is
 * `@example.test` and every address is loopback.
 */
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designEntryHtml } from "@pressbed/editors/design-page";
import { slidesEntryHtml } from "@pressbed/editors/slides";
import { whiteboardEntryHtml } from "@pressbed/editors/whiteboard";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import { buildArtifactFiles } from "../../src/artifacts/bundle.ts";
import { api, csrfOf, send, startServer, TOKEN } from "../support/blackbox.ts";
import type { Running } from "../support/blackbox.ts";
import { launchBrowser, runPressbedCli } from "./support/harness.ts";
import type { CliOptions, E2eWorld } from "./support/harness.ts";

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

// --- The site: one server with a site listener, an owner cookie and a browser ----------------

interface SiteWorld {
  readonly server: Running;
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
  /** `pressbed_session=<value>` of the owner. */
  readonly cookie: string;
  readonly browser: Browser;
  /** The slice of a world that the command needs. */
  readonly cli: E2eWorld;
}

class Site extends Context.Service<Site, SiteWorld>()("pressbed/e2e/Suite6Site") {}

const signIn = (server: Running) =>
  Effect.gen(function* () {
    const form = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const submitted = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: new URLSearchParams({
        csrf: csrfOf(form.text),
        next: "/dashboard",
        token: TOKEN,
      }).toString(),
      headers: { ...FORM, Cookie: (form.headers["set-cookie"] ?? "").split(";")[0] ?? "" },
    });
    assert.strictEqual(submitted.status, 303);
    const cookie = (submitted.headers["set-cookie"] ?? "")
      .split(/, (?=[A-Za-z_-]+=)/u)
      .map((line) => line.split(";")[0] ?? "")
      .find((item) => item.startsWith("pressbed_session=") && item.length > 17);
    assert.isDefined(cookie, "the owner has a session cookie");
    return String(cookie);
  });

const siteLayer = Layer.effect(
  Site,
  Effect.gen(function* () {
    const server = yield* startServer({ args: SITE_ARGS });
    const cookie = yield* signIn(server);
    const browser = yield* launchBrowser;
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-suite6-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    const home = join(root, "home");
    const work = join(root, "work");
    mkdirSync(home);
    mkdirSync(work);
    const origin = `http://127.0.0.1:${server.port}`;
    const cli = { server, origin, home, work } as unknown as E2eWorld;
    return { server, origin, cookie, browser, cli };
  }),
);

// --- Small helpers ---------------------------------------------------------------------------

const RUN = Date.now().toString(36);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `check` until it is true. The last error, if any, goes into the failure. */
const until = async (
  check: () => Promise<boolean> | boolean,
  what: string,
  wait = 20_000,
): Promise<void> => {
  const end = Date.now() + wait;
  let last: unknown;
  for (;;) {
    try {
      if (await check()) {
        return;
      }
      last = undefined;
    } catch (error) {
      last = error;
    }
    if (Date.now() > end) {
      throw new Error(
        `timed out waiting for ${what}${last === undefined ? "" : `: ${String(last)}`}`,
      );
    }
    await sleep(100);
  }
};

const bundleOf = (type: string): string => {
  const name = [...buildArtifactFiles().keys()].find((file) => file.startsWith(`types/${type}.`));
  assert.isDefined(name, `a ${type} bundle`);
  return String(name);
};

const ENTRIES = {
  design: () => designEntryHtml(bundleOf("design")),
  slides: () => slidesEntryHtml(bundleOf("slides")),
  whiteboard: () => whiteboardEntryHtml(bundleOf("whiteboard")),
} as const;

/** Make a site and mark it as an artifact of `type`. Returns its id. */
const makeArtifact = (
  site: SiteWorld,
  type: string,
  files: Readonly<Record<string, string>>,
  title: string,
) =>
  Effect.gen(function* () {
    for (const text of Object.values(files)) {
      const stored = yield* api(site.server, `/api/blobs/${sha256(text)}`, {
        method: "PUT",
        bytes: new TextEncoder().encode(text),
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.strictEqual(stored.status, 200);
    }
    const made = yield* api(site.server, "/api/sites", {
      json: {
        files: Object.entries(files).map(([path, text]) => ({ path, sha256: sha256(text) })),
        title,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* Effect.sync(() => {
      const db = new DatabaseSync(join(site.server.dir, "data", "pressbed.db"));
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE drafts SET artifact_type = ? WHERE draft_id = ?").run(type, id);
      db.close();
    });
    return id;
  });

/** The head version of an artifact. */
const headOf = (site: SiteWorld, id: string) =>
  Effect.gen(function* () {
    const versions = yield* api(site.server, `/api/a/${id}/v`);
    assert.strictEqual(versions.status, 200, JSON.stringify(versions.body));
    return Number(versions.body["head"]);
  });

/** Commit files on top of the head, the way an agent does. */
const commitFiles = (
  site: SiteWorld,
  id: string,
  files: Readonly<Record<string, string | null>>,
  msg = "agent",
) =>
  Effect.gen(function* () {
    const head = yield* headOf(site, id);
    const done = yield* api(site.server, `/api/a/${id}/v`, { json: { base: head, files, msg } });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    return Number(done.body["version"].n);
  });

/** A typed artifact with an editor entry page and its project files. */
const typedArtifact = (
  site: SiteWorld,
  type: keyof typeof ENTRIES,
  files: Readonly<Record<string, string>>,
  title: string,
  withShot = false,
) =>
  Effect.gen(function* () {
    // The editor entry pages do not load the capture helper: a page that wants a picture saved adds it.
    const entry = withShot
      ? ENTRIES[type]().replace(
          '<script src="/_/',
          '<script src="/_/shot.js"></script>\n<script src="/_/',
        )
      : ENTRIES[type]();
    const id = yield* makeArtifact(site, type, { "index.html": entry }, title);
    if (Object.keys(files).length > 0) {
      yield* commitFiles(site, id, files, "seed");
    }
    return id;
  });

/** The text of one file of an artifact, or `undefined` when there is none. */
const fileOf = (site: SiteWorld, id: string, path: string) =>
  Effect.gen(function* () {
    const read = yield* api(site.server, `/api/a/${id}/f/${path}`);
    return read.status === 200 ? String(read.body["content"]) : undefined;
  });

/** Wait until a file of the artifact satisfies `check`. Returns its text. */
const waitFile = (
  site: SiteWorld,
  id: string,
  path: string,
  check: (text: string) => boolean,
  what: string,
  wait = 30_000,
) =>
  Effect.promise(async () => {
    let seen = "";
    await until(
      async () => {
        const text = await Effect.runPromise(fileOf(site, id, path));
        seen = text ?? "";
        return text !== undefined && check(text);
      },
      `${what} (last: ${seen.slice(0, 300)})`,
      wait,
    );
    return seen;
  });

const json = <A = any>(text: string): A => JSON.parse(text) as A;

/** The `pressbed` command, as the agent on the other side of the page. */
const cli = (site: SiteWorld, args: ReadonlyArray<string>, options?: CliOptions) =>
  Effect.gen(function* () {
    const result = yield* runPressbedCli(site.cli, [...args, "--json"], options);
    assert.strictEqual(result.code, 0, `${args.join(" ")}: ${result.stderr}${result.stdout}`);
    assert.strictEqual(result.json?.ok, true, result.stdout);
    return result.json.data as any;
  });

// --- The browser -----------------------------------------------------------------------------

interface Tab {
  readonly context: BrowserContext;
  readonly page: Page;
  /** Uncaught errors and console errors, minus the noise a sandboxed frame makes. */
  readonly problems: Array<string>;
}

interface TabOptions {
  readonly width?: number;
  readonly height?: number;
  readonly touch?: boolean;
  readonly mobile?: boolean;
  readonly scale?: number;
}

const openTab = (site: SiteWorld, options: TabOptions = {}) =>
  Effect.acquireRelease(
    Effect.promise(async (): Promise<Tab> => {
      const context = await site.browser.newContext({
        viewport: { width: options.width ?? 1280, height: options.height ?? 800 },
        hasTouch: options.touch ?? false,
        isMobile: options.mobile ?? false,
        deviceScaleFactor: options.scale ?? 1,
        acceptDownloads: true,
      });
      const [name = "", ...rest] = site.cookie.split("=");
      await context.addCookies([{ name, value: rest.join("="), url: site.origin }]);
      const page = await context.newPage();
      const problems: Array<string> = [];
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
      page.on("console", (message) => {
        const text = message.text();
        if (
          message.type() === "error" &&
          !text.startsWith("Failed to load resource") &&
          !text.includes("focus-without-user-activation")
        ) {
          problems.push(`console: ${text}`);
        }
      });
      return { context, page, problems };
    }),
    (tab) => Effect.promise(() => tab.context.close()),
  );

/** Open `/f/<id>` and give back the editor frame once `ready` is on the page. */
const openFrame = async (site: SiteWorld, tab: Tab, id: string, ready: string): Promise<Frame> => {
  await tab.page.goto(`${site.origin}/f/${id}`);
  const handle = await tab.page.waitForSelector("#pb-frame", { timeout: 20_000 });
  const frame = await handle.contentFrame();
  assert.isNotNull(frame, "the viewer has a frame");
  const inner = frame as Frame;
  await inner.waitForLoadState("load");
  await inner.waitForSelector(ready, { timeout: 30_000 });
  return inner;
};

/** The sync status line of an editor. */
const statusOf = (frame: Frame): Promise<string> =>
  frame.locator("#status").innerText({ timeout: 5_000 });

const whenSaved = async (frame: Frame, what = "the saved status"): Promise<void> => {
  await until(async () => /^Saved · v\d+/u.test(await statusOf(frame)), what, 30_000);
};

// --- The design canvas -----------------------------------------------------------------------

interface BoardSpec {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly title?: string;
}

const canvasJson = (
  boards: Readonly<Record<string, BoardSpec>>,
  notes: Readonly<Record<string, unknown>> = {},
  title = "Suite 6",
): string => JSON.stringify({ title, boards, order: Object.keys(boards), notes }, null, 1);

const BOARD_SPOT = ".board[data-name]";

/** The selector of a board of the canvas. */
const board = (name: string): string => `.board[data-name="${name}"]`;

/** The text of a node inside a board's shadow root. */
const shadowText = (frame: Frame, name: string, selector: string): Promise<string | null> =>
  frame.evaluate(
    ([wanted, query]) => {
      const surface = document.querySelector(`.board[data-name="${wanted}"] .surface`);
      return surface?.shadowRoot?.querySelector(query)?.textContent ?? null;
    },
    [name, selector] as const,
  );

/**
 * The background a board declares for its own host: the last `:host` rule of its shadow stylesheets
 * that sets one. The page's `.board, .surface` rule paints over it, so the computed colour of the
 * host is the card colour; the declared one is what the board's CSS says.
 */
const hostBackground = (frame: Frame, name: string): Promise<string> =>
  frame.evaluate((wanted) => {
    const surface = document.querySelector(`.board[data-name="${wanted}"] .surface`);
    let found = "";
    for (const sheet of Array.from(surface?.shadowRoot?.styleSheets ?? [])) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (
          rule instanceof CSSStyleRule &&
          rule.selectorText === ":host" &&
          rule.style.backgroundColor !== ""
        ) {
          found = rule.style.backgroundColor;
        }
      }
    }
    return found;
  }, name);

/** The scale of the world from its transform. */
const worldScale = (frame: Frame): Promise<number> =>
  frame.evaluate(() => {
    const world = document.querySelector("#world");
    return world === null ? 0 : new DOMMatrixReadOnly(getComputedStyle(world).transform).a;
  });

const openDesign = async (site: SiteWorld, tab: Tab, id: string, boards: number) => {
  const frame = await openFrame(site, tab, id, ".design-app");
  await until(
    async () => (await frame.locator(BOARD_SPOT).count()) === boards,
    `${boards} artboards`,
  );
  await whenSaved(frame, "the first status");
  return frame;
};

/** Two artboards, the first one linking to the second. */
const PRODUCT_HEAD = `<!doctype html><title>Product</title><x-dc><helmet><style>body{background:#fbfaf6}</style></helmet>`;
const PRODUCT = `${PRODUCT_HEAD}<h1>Arc reading lamp</h1><p>Quiet light.</p></x-dc>`;
const PLANS = `<h1>Plans</h1><p>Three tiers.</p>`;
const THREE = {
  "Main.html": { x: 0, y: 0, w: 480, h: 320, title: "Main" },
  "Plans.html": { x: 560, y: 0, w: 480, h: 320, title: "Plans" },
  "Extra.html": { x: 1120, y: 0, w: 480, h: 320, title: "Extra" },
} as const;
const threeFiles = (): Record<string, string> => ({
  "project/canvas.json": canvasJson(THREE, { n1: { x: 0, y: 400, w: 240, text: "Ship the lamp" } }),
  "project/Main.html": PRODUCT,
  "project/Plans.html": PLANS,
  "project/Extra.html": `<h1>Extra</h1>`,
});

// --- The whiteboard --------------------------------------------------------------------------

/** Every shape document of a whiteboard, by id. */
const shapesOf = (site: SiteWorld, id: string) =>
  Effect.gen(function* () {
    const listed = yield* api(site.server, `/api/a/${id}/d?prefix=shapes/`);
    assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
    const out: Record<string, any> = {};
    for (const doc of listed.body["docs"] as ReadonlyArray<{ readonly path: string }>) {
      const one = yield* api(site.server, `/api/a/${id}/d/${doc.path}`);
      if (one.status === 200) {
        out[doc.path.replace(/^shapes\//u, "")] = one.body["doc"]["data"];
      }
    }
    return out;
  });

/** Wait until the whiteboard's documents satisfy `check`. */
const waitShapes = (
  site: SiteWorld,
  id: string,
  check: (shapes: Record<string, any>) => boolean,
  what: string,
  wait = 30_000,
) =>
  Effect.promise(async () => {
    let seen: Record<string, any> = {};
    await until(
      async () => {
        seen = await Effect.runPromise(shapesOf(site, id));
        return check(seen);
      },
      `${what} (last: ${JSON.stringify(seen).slice(0, 400)})`,
      wait,
    );
    return seen;
  });

const putShape = (site: SiteWorld, id: string, name: string, data: unknown) =>
  Effect.gen(function* () {
    const done = yield* api(site.server, `/api/a/${id}/d/shapes/${name}`, {
      method: "PUT",
      json: data,
      headers: { "If-Match": "0" },
    });
    assert.isTrue(done.status === 200 || done.status === 201, JSON.stringify(done.body));
  });

const centerOf = async (frame: Frame, selector: string): Promise<{ x: number; y: number }> => {
  const box = await frame.locator(selector).boundingBox();
  assert.isNotNull(box, `${selector} is on the page`);
  const found = box as { x: number; y: number; width: number; height: number };
  return { x: found.x + found.width / 2, y: found.y + found.height / 2 };
};

const lineEnds = (frame: Frame): Promise<Array<{ x1: number; x2: number }>> =>
  frame.evaluate(() =>
    Array.from(document.querySelectorAll("#world line[data-id]")).map((el) => ({
      x1: Number(el.getAttribute("x1")),
      x2: Number(el.getAttribute("x2")),
    })),
  );

// --- Saving a picture ------------------------------------------------------------------------

/** A page that answers the viewer's picture request with `reply`, a source text for the answer. */
const spoofHtml = (
  reply: string,
): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Spoof</title></head>
<body><h1>Spoof</h1>
<script>
window.addEventListener("message", function (event) {
  var data = event.data;
  if (!data || data.type !== "pressbed:shot" || !event.ports[0]) { return; }
  event.ports[0].postMessage(${reply});
});
</script></body></html>`;

const PNG_MAGIC = "[137,80,78,71,13,10,26,10]";

/** Each is a picture that must never reach the reader's disk. */
const SPOOFS: Readonly<Record<string, string>> = {
  "HTML bytes under a PNG label": `{ nonce: data.nonce, mime: "image/png", bytes: new TextEncoder().encode("<html><scr" + "ipt>alert(1)</scr" + "ipt>") }`,
  "a wrong nonce": `{ nonce: "x".repeat(24), mime: "image/png", bytes: new Uint8Array(${PNG_MAGIC}).buffer }`,
};

/** Press Save, pick `item` and read the download. */
const takeSave = async (page: Page, item: string): Promise<{ name: string; bytes: Buffer }> => {
  await page.click('button[aria-label="Save"]');
  const waiting = page.waitForEvent("download", { timeout: 30_000 });
  await page.getByRole("button", { name: item }).click();
  const download = await waiting;
  const chunks: Array<Buffer> = [];
  for await (const chunk of await download.createReadStream()) {
    chunks.push(Buffer.from(chunk));
  }
  return { name: download.suggestedFilename(), bytes: Buffer.concat(chunks) };
};

// --- Touch ---------------------------------------------------------------------------------------

/** Two fingers at `(x, y)`, `from` px apart, spread to `to` px apart. The browser sees real touch input. */
const pinchOnce = async (
  tab: Tab,
  x: number,
  y: number,
  from: number,
  to: number,
): Promise<void> => {
  const cdp = await tab.context.newCDPSession(tab.page);
  const touches = (gap: number) => [
    { x: x - gap / 2, y, id: 1 },
    { x: x + gap / 2, y, id: 2 },
  ];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: touches(from) });
  const steps = 12;
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: touches(from + ((to - from) * step) / steps),
    });
    await sleep(30);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
};

/** A pinch that a busy machine may drop is made again until `grown` says the page moved. */
const pinch = async (
  tab: Tab,
  at: () => Promise<{ x: number; y: number }>,
  from: number,
  to: number,
  grown: () => Promise<boolean>,
  what: string,
): Promise<void> => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const spot = await at();
    await pinchOnce(tab, spot.x, spot.y, from, to);
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      if (await grown()) {
        return;
      }
      await sleep(100);
    }
  }
  assert.fail(`the pinch did not move ${what}`);
};

const viewportScale = (tab: Tab): Promise<number> =>
  tab.page.evaluate(() => window.visualViewport?.scale ?? 0);

const PLAIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Plain</title>
<style>body{font:18px sans-serif;margin:0;padding:24px}</style></head>
<body><h1>Plain page</h1><p>Words that a reader zooms into.</p></body></html>`;

describe("e2e suite 6: design, slides and whiteboard editors in the viewer", () => {
  it.layer(siteLayer, { timeout: 180_000 })("one site", (it) => {
    it.effect(
      "E34 creates a design canvas from the command and fills it",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            // The command makes a design artifact. A typed artifact takes writes under `project/` only.
            const created = yield* cli(site, [
              "artifact",
              "create",
              "--type",
              "design",
              "--title",
              `E34 canvas ${RUN}`,
            ]);
            assert.strictEqual(created.artifact.type, "design");
            const ref = String(created.artifact.id);
            const refused = yield* api(site.server, `/api/a/${ref}/v`, {
              json: { files: { "index.html": "<p>no</p>" }, msg: "outside" },
            });
            assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
            assert.include(JSON.stringify(refused.body), "write only under project/");
            const refusedByCli = yield* runPressbedCli(site.cli, [
              "artifact",
              "commit",
              ref,
              "--msg",
              "outside",
              "--files",
              JSON.stringify({ "notes.txt": "x" }),
              "--json",
            ]);
            assert.notStrictEqual(refusedByCli.code, 0, refusedByCli.stdout);
            assert.include(refusedByCli.stdout + refusedByCli.stderr, "project/");
            // A layer that is not a type artifact is refused: the built-in `design` cannot be replaced.
            const overwrite = yield* runPressbedCli(site.cli, [
              "artifact",
              "create",
              "--type",
              "design",
              "--layer",
              "design",
              "--json",
            ]);
            assert.notStrictEqual(overwrite.code, 0, overwrite.stdout);

            // Publish a canvas the way an agent does: `canvas.json` and one file per artboard.
            const id = yield* typedArtifact(site, "design", {}, `E34 canvas ${RUN}`);
            const files = threeFiles();
            const pushed = yield* cli(site, [
              "artifact",
              "commit",
              id,
              "--base",
              "1",
              "--msg",
              "publish canvas",
              "--files",
              JSON.stringify(files),
            ]);
            assert.strictEqual(pushed.version.n, 2);
            assert.sameMembers(Object.keys(pushed.version.files), [
              "index.html",
              ...Object.keys(files),
            ]);

            const tab = yield* openTab(site);
            yield* Effect.promise(async () => {
              const frame = await openDesign(site, tab, id, 3);
              assert.strictEqual(await frame.locator("#world [data-note]").count(), 1);
              assert.strictEqual(
                await frame.locator("#world [data-note]").innerText(),
                "Ship the lamp",
              );
              assert.strictEqual(await shadowText(frame, "Main.html", "h1"), "Arc reading lamp");
              assert.strictEqual(await shadowText(frame, "Plans.html", "h1"), "Plans");
              assert.strictEqual(await hostBackground(frame, "Main.html"), "rgb(251, 250, 246)");
              assert.strictEqual(await frame.locator(".board .label").first().innerText(), "Main");
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    /** A design artifact with the three boards, open in a tab. */
    const openThree = (
      site: SiteWorld,
      label: string,
      options: TabOptions = {},
      withShot = false,
    ) =>
      Effect.gen(function* () {
        const id = yield* typedArtifact(site, "design", threeFiles(), `${label} ${RUN}`, withShot);
        const tab = yield* openTab(site, options);
        const frame = yield* Effect.promise(() => openDesign(site, tab, id, 3));
        return { id, tab, frame };
      });

    const h1Of = (name: string): string => `${board(name)} h1`;

    it.effect(
      "E35 a hand edit saves a style and retyped text, and nothing else changes",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const { id, tab, frame } = yield* openThree(site, "E35");
            yield* Effect.promise(async () => {
              await frame.locator(h1Of("Main.html")).click();
              const color = frame.locator('#panel input[name="style-color"]');
              await color.fill("#ff0000");
              await color.press("Enter");
              await frame.locator(h1Of("Main.html")).dblclick();
              await tab.page.keyboard.press("Control+A");
              await tab.page.keyboard.type("Desk lamp");
              await tab.page.keyboard.press("Escape");
            });
            const saved = yield* waitFile(
              site,
              id,
              "project/Main.html",
              (text) => text.includes("Desk lamp") && text.includes("color: rgb(255, 0, 0)"),
              "the retyped board",
            );
            assert.notInclude(saved, "contenteditable");
            assert.strictEqual(
              saved,
              PRODUCT.replace(
                "<h1>Arc reading lamp</h1>",
                '<h1 style="color: rgb(255, 0, 0);">Desk lamp</h1>',
              ),
            );
            // The other boards and the canvas are as they were.
            assert.strictEqual(yield* fileOf(site, id, "project/Plans.html"), PLANS);
            assert.deepEqual(
              json(String(yield* fileOf(site, id, "project/canvas.json"))),
              json(threeFiles()["project/canvas.json"] as string),
            );
            yield* Effect.promise(() => whenSaved(frame));
            assert.deepEqual(tab.problems, []);
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E36 undo brings the old text back and saves it",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const { id, tab, frame } = yield* openThree(site, "E36");
            yield* Effect.promise(async () => {
              await frame.locator(h1Of("Main.html")).dblclick();
              await tab.page.keyboard.press("Control+A");
              await tab.page.keyboard.type("Desk lamp");
              await tab.page.keyboard.press("Escape");
              assert.strictEqual(await shadowText(frame, "Main.html", "h1"), "Desk lamp");
            });
            yield* waitFile(
              site,
              id,
              "project/Main.html",
              (text) => text.includes("Desk lamp"),
              "the retyped board",
            );
            yield* Effect.promise(async () => {
              await whenSaved(frame);
              await tab.page.keyboard.press("Control+Z");
              await until(
                async () => (await shadowText(frame, "Main.html", "h1")) === "Arc reading lamp",
                "the old text",
              );
            });
            const saved = yield* waitFile(
              site,
              id,
              "project/Main.html",
              (text) => text.includes("Arc reading lamp"),
              "the undone board",
            );
            assert.notInclude(saved, "Desk lamp");
            assert.strictEqual(saved, PRODUCT);
            assert.deepEqual(tab.problems, []);
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E37 an agent edits the other board and the open editor follows without a reload",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const { id, tab, frame } = yield* openThree(site, "E37");
            yield* Effect.promise(() =>
              tab.page.evaluate(() => ((window as any).__kept = "same page")),
            );
            const pushed = yield* cli(site, [
              "artifact",
              "commit",
              id,
              "--base",
              String(yield* headOf(site, id)),
              "--msg",
              "pricing",
              "--files",
              JSON.stringify({ "project/Plans.html": "<h1>Pricing</h1><p>Three tiers.</p>" }),
            ]);
            assert.strictEqual(pushed.version.n, 3);
            yield* Effect.promise(async () => {
              await until(
                async () => (await shadowText(frame, "Plans.html", "h1")) === "Pricing",
                "the live edit",
              );
              assert.strictEqual(
                await tab.page.evaluate(() => (window as any).__kept),
                "same page",
              );
              assert.strictEqual(await shadowText(frame, "Main.html", "h1"), "Arc reading lamp");
              await until(
                async () => (await statusOf(frame)).startsWith("Saved · v3"),
                "the new version",
              );
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E38 a person and an agent on one board: the person's copy is kept next to it",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const { id, tab, frame } = yield* openThree(site, "E38");
            // Hold the person's save until the agent's commit has landed: the order no longer
            // depends on how busy the machine is.
            let release: () => void = () => undefined;
            const agentFirst = new Promise<void>((resolve) => {
              release = resolve;
            });
            yield* Effect.promise(async () => {
              await tab.page.route(/\/api\/a\/[^/]+\/v(\?.*)?$/u, async (route) => {
                if (route.request().method() === "POST") {
                  await agentFirst;
                }
                await route.continue();
              });
              // The note may give way to the next status quickly: keep every status text.
              await frame.evaluate(() => {
                const seen: Array<string> = [];
                (window as any).__statuses = seen;
                const status = document.querySelector("#status");
                const note = () => seen.push(status?.textContent ?? "");
                if (status !== null) {
                  new MutationObserver(note).observe(status, {
                    childList: true,
                    characterData: true,
                    subtree: true,
                  });
                }
              });
              await frame.locator(h1Of("Main.html")).click();
              const background = frame.locator('#panel input[name="style-background"]');
              await background.fill("#ffff00");
              await background.press("Enter");
            });
            // The agent gets there first.
            const agent = yield* commitFiles(
              site,
              id,
              {
                "project/Main.html": `${PRODUCT_HEAD}<h1>Agent headline</h1><p>Quiet light.</p></x-dc>`,
              },
              "agent headline",
            );
            assert.isAtLeast(agent, 3);
            release();
            yield* Effect.promise(() =>
              until(
                async () =>
                  (await frame.evaluate(() => (window as any).__statuses as Array<string>)).some(
                    (text) => text.startsWith("Saved elsewhere first"),
                  ),
                "the conflict note",
              ),
            );
            const mine = yield* waitFile(
              site,
              id,
              "project/Main-mine.html",
              (text) => text.includes("rgb(255, 255, 0)"),
              "the person's copy",
            );
            assert.include(mine, "Arc reading lamp");
            const canvas = json(
              yield* waitFile(
                site,
                id,
                "project/canvas.json",
                (text) => text.includes("(my edit)"),
                "the canvas with the copy",
              ),
            );
            assert.include(canvas.boards["Main-mine.html"].title, "(my edit)");
            assert.include(canvas.order, "Main-mine.html");
            assert.include(String(yield* fileOf(site, id, "project/Main.html")), "Agent headline");
            yield* Effect.promise(async () => {
              await until(
                async () => (await frame.locator(BOARD_SPOT).count()) === 4,
                "the fourth board",
              );
              assert.strictEqual(await shadowText(frame, "Main.html", "h1"), "Agent headline");
              assert.strictEqual(
                await shadowText(frame, "Main-mine.html", "h1"),
                "Arc reading lamp",
              );
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E39 layout edits: resize, add a board and a note, and the canvas keeps them",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const { id, tab, frame } = yield* openThree(site, "E39");
            yield* Effect.promise(async () => {
              await frame.locator(`${board("Plans.html")} .label`).click();
              const width = frame.locator('#panel input[name="w"]');
              await width.fill("500");
              await width.press("Enter");
              await frame.locator("#add-board").click();
              await until(
                async () => (await frame.locator(BOARD_SPOT).count()) === 4,
                "the new board",
              );
              await frame.locator("#add-note").click();
              await until(
                async () => (await frame.locator("#world [data-note]").count()) === 2,
                "the second note",
              );
            });
            const canvas = json(
              yield* waitFile(
                site,
                id,
                "project/canvas.json",
                (text) => text.includes("Board.html") && Object.keys(json(text).notes).length === 2,
                "the canvas with the new parts",
              ),
            );
            assert.strictEqual(canvas.boards["Plans.html"].w, 500);
            assert.strictEqual(canvas.boards["Main.html"].w, 480);
            assert.include(canvas.order, "Board.html");
            assert.strictEqual(canvas.boards["Board.html"].x, 1120 + 480 + 80);
            const fresh = yield* waitFile(
              site,
              id,
              "project/Board.html",
              (text) => text.includes("<h1"),
              "the new board file",
            );
            assert.include(fresh, "Heading");
            yield* Effect.promise(async () => {
              const wide = await frame.evaluate(() => {
                const notes = Array.from(document.querySelectorAll("#world [data-note]")).filter(
                  (note) => note.getAttribute("data-note") !== "n1",
                );
                return notes.map((note) => note.getBoundingClientRect().width);
              });
              assert.strictEqual(wide.length, 1);
              assert.isAtLeast(Math.min(...wide), 219);
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E40 an agent's x-dc wrapper keeps its helmet and its bytes when the text changes",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const legacy =
              "<!doctype html><title>Legacy</title><x-dc><helmet><style>body{background:#102030;color:#fff}</style></helmet><h1>Old</h1><p>Wrapped copy</p></x-dc>\n";
            const id = yield* typedArtifact(
              site,
              "design",
              {
                "project/canvas.json": canvasJson({
                  "Legacy.dc.html": { x: 0, y: 0, w: 480, h: 320, title: "Legacy" },
                }),
                "project/Legacy.dc.html": legacy,
              },
              `E40 ${RUN}`,
            );
            const tab = yield* openTab(site);
            yield* Effect.promise(async () => {
              const frame = await openDesign(site, tab, id, 1);
              assert.strictEqual(await hostBackground(frame, "Legacy.dc.html"), "rgb(16, 32, 48)");
              assert.strictEqual(await shadowText(frame, "Legacy.dc.html", "h1"), "Old");
              await frame.locator(h1Of("Legacy.dc.html")).dblclick();
              await tab.page.keyboard.press("Control+A");
              await tab.page.keyboard.type("New");
              await tab.page.keyboard.press("Escape");
              assert.deepEqual(tab.problems, []);
            });
            const saved = yield* waitFile(
              site,
              id,
              "project/Legacy.dc.html",
              (text) => text.includes("<h1>New</h1>"),
              "the retyped legacy board",
            );
            assert.strictEqual(saved, legacy.replace("<h1>Old</h1>", "<h1>New</h1>"));
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E41 play mode walks a link inside the stage and leaves the page alone",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const id = yield* typedArtifact(
              site,
              "design",
              {
                "project/canvas.json": canvasJson({
                  "Main.html": { x: 0, y: 0, w: 480, h: 320, title: "Product" },
                  "Plans.html": { x: 560, y: 0, w: 480, h: 320, title: "Plans" },
                }),
                "project/Main.html": '<h1>Product</h1><p><a href="Plans.html">See plans</a></p>',
                "project/Plans.html": "<h1>Plans</h1><p>Three tiers.</p>",
              },
              `E41 ${RUN}`,
            );
            const tab = yield* openTab(site);
            yield* Effect.promise(async () => {
              const frame = await openDesign(site, tab, id, 2);
              const before = frame.url();
              const viewer = tab.page.url();
              await tab.page.evaluate(() => ((window as any).__kept = "same page"));
              await frame.locator("#play").click();
              await frame.waitForSelector("#player:not([hidden])");
              assert.strictEqual(await frame.locator("#p-title").innerText(), "Product");
              assert.isTrue(await frame.locator("#p-back").isDisabled());
              assert.strictEqual(await frame.locator("#p-count").innerText(), "1 / 2");
              await frame.locator("#stage a").click();
              await until(
                async () => (await frame.locator("#p-title").innerText()) === "Plans",
                "the linked board",
              );
              assert.isFalse(await frame.locator("#p-back").isDisabled());
              assert.strictEqual(frame.url(), before);
              assert.strictEqual(tab.page.url(), viewer);
              assert.include(new URL(tab.page.url()).pathname, "/f/");
              assert.strictEqual(
                await tab.page.evaluate(() => (window as any).__kept),
                "same page",
              );
              await frame.locator("#p-back").click();
              await until(
                async () => (await frame.locator("#p-title").innerText()) === "Product",
                "the way back",
              );
              assert.isTrue(await frame.locator("#p-back").isDisabled());
              await tab.page.keyboard.press("Escape");
              await frame.waitForSelector("#player", { state: "hidden" });
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E44 a 15-slide canvas on a phone: the first slide fills the screen and Fit shrinks them all",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const boards: Record<string, BoardSpec> = {};
            const files: Record<string, string> = {};
            for (let n = 1; n <= 15; n += 1) {
              const name = `S${String(n).padStart(2, "0")}.html`;
              boards[name] = { x: (n - 1) * 720, y: 0, w: 640, h: 400, title: `Slide ${n}` };
              files[`project/${name}`] = `<h1 style="margin:0;padding:48px">Slide ${n}</h1>`;
            }
            files["project/canvas.json"] = canvasJson(boards);
            const id = yield* typedArtifact(site, "design", files, `E44 ${RUN}`);
            const tab = yield* openTab(site, {
              width: 390,
              height: 800,
              touch: true,
              mobile: true,
            });
            yield* Effect.promise(async () => {
              const frame = await openDesign(site, tab, id, 15);
              const first = await frame.evaluate(() => {
                const box = document
                  .querySelector('.board[data-name="S01.html"]')
                  ?.getBoundingClientRect();
                const label = document.querySelector('.board[data-name="S01.html"] .label');
                return {
                  left: box?.left ?? -1,
                  right: box?.right ?? -1,
                  width: box?.width ?? 0,
                  inner: window.innerWidth,
                  label: label === null ? "none" : getComputedStyle(label).display,
                };
              });
              assert.isAbove(first.width, 300);
              assert.isAtLeast(first.left, 0);
              assert.isAtMost(first.right, first.inner);
              assert.notStrictEqual(first.label, "none");
              assert.strictEqual(first.label, "block");
              await frame.locator("#fit").click();
              await until(
                async () =>
                  frame.evaluate(() =>
                    Array.from(document.querySelectorAll(".board")).every(
                      (el) => el.getBoundingClientRect().width < 48,
                    ),
                  ),
                "every slide below the tiny size",
              );
              const hidden = await frame.evaluate(() =>
                Array.from(document.querySelectorAll(".board .label")).map(
                  (el) => getComputedStyle(el).display,
                ),
              );
              assert.strictEqual(hidden.length, 15);
              assert.isTrue(hidden.every((display) => display === "none"));
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E43 slides Present steps with the keys, stops at the end and Escape leaves",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const id = yield* typedArtifact(
              site,
              "slides",
              {
                "project/canvas.json": canvasJson({
                  Title: { x: 0, y: 0, w: 1280, h: 720 },
                  Agenda: { x: 1360, y: 0, w: 1280, h: 720 },
                }),
                "project/Title.html": "<h1>Welcome</h1>",
                "project/Agenda.html": "<h1>Agenda</h1>",
              },
              `E43 ${RUN}`,
            );
            const tab = yield* openTab(site);
            yield* Effect.promise(async () => {
              const frame = await openFrame(site, tab, id, ".slides-shell");
              await until(
                async () => (await frame.locator("#strip .thumb").count()) === 2,
                "two thumbnails",
              );
              await whenSaved(frame, "the first status");
              await frame.locator("#present").click();
              await frame.waitForSelector("#player", { state: "visible" });
              const count = (): Promise<string> => frame.locator("#p-count").innerText();
              assert.strictEqual(await count(), "1 / 2");
              // The player takes the screen and the frame loses focus; give it back before the keys.
              await tab.page.evaluate(() =>
                (document.querySelector("#pb-frame") as HTMLElement).focus(),
              );
              await tab.page.keyboard.press("ArrowRight");
              await until(async () => (await count()) === "2 / 2", "the second slide");
              await tab.page.keyboard.press("ArrowRight");
              await sleep(300);
              assert.strictEqual(await count(), "2 / 2");
              await tab.page.keyboard.press("ArrowLeft");
              await until(async () => (await count()) === "1 / 2", "the first slide again");
              await tab.page.keyboard.press("Escape");
              await frame.waitForSelector("#player", { state: "hidden" });
              await until(
                async () => frame.evaluate(() => document.fullscreenElement === null),
                "the end of fullscreen",
              );
              // Add a slide: it goes after the last one, on the grid of 1280 by 720 with an 80 gap.
              // The page is still settling after fullscreen, so a first press can be lost: press until it counts.
              await until(async () => {
                if ((await frame.locator("#strip .thumb").count()) === 3) {
                  return true;
                }
                await frame.locator("#add").click();
                await sleep(700);
                return (await frame.locator("#strip .thumb").count()) === 3;
              }, "the added thumbnail");
              assert.deepEqual(tab.problems, []);
            });
            const canvas = json(
              yield* waitFile(
                site,
                id,
                "project/canvas.json",
                (text) => "Slide" in json(text).boards,
                "the canvas with the new slide",
              ),
            );
            assert.deepEqual(canvas.boards["Slide"], { x: 2720, y: 0, w: 1280, h: 720 });
            assert.include(canvas.order, "Slide");
            assert.isDefined(
              yield* waitFile(
                site,
                id,
                "project/Slide.html",
                (text) => text.includes("<h1"),
                "the new slide file",
              ),
            );
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E49 whiteboard shapes are documents: draw, drag, recolour, delete, and an agent's text shows live",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const id = yield* typedArtifact(site, "whiteboard", {}, `E49 ${RUN}`);
            const box = (label: string, x: number) => ({
              kind: "box",
              x,
              y: 100,
              w: 140,
              h: 60,
              text: label,
            });
            yield* putShape(site, id, "web", box("Web", 40));
            yield* putShape(site, id, "api", box("API", 320));
            yield* putShape(site, id, "db", box("DB", 600));
            yield* putShape(site, id, "e1", { kind: "arrow", from: "web", to: "api" });
            const tab = yield* openTab(site);
            const frame = yield* Effect.promise(async () => {
              const found = await openFrame(site, tab, id, ".whiteboard-app #view");
              await until(
                async () => (await found.locator("#world .shape").count()) === 3,
                "three shapes",
              );
              await until(async () => (await lineEnds(found)).length === 1, "the arrow");
              const [edge] = await lineEnds(found);
              // The arrow runs from the right edge of Web (40 + 140) to the left edge of API.
              assert.strictEqual(edge?.x1, 180);
              assert.strictEqual(edge?.x2, 320);
              return found;
            });

            // Drag DB to the right: the document moves, and the board keeps the shape.
            yield* Effect.promise(async () => {
              const from = await centerOf(frame, '#world .shape[data-id="db"]');
              await tab.page.mouse.move(from.x, from.y);
              await tab.page.mouse.down();
              await tab.page.mouse.move(from.x + 60, from.y + 20, { steps: 6 });
              await tab.page.mouse.move(from.x + 120, from.y + 40, { steps: 6 });
              await tab.page.mouse.up();
            });
            const dragged = yield* waitShapes(
              site,
              id,
              (all) => all["db"]?.x > 600,
              "the dragged shape",
            );
            assert.isAbove(dragged["db"].y, 100);

            // An agent changes a text through the API; the open board shows it with no action.
            const patched = yield* api(site.server, `/api/a/${id}/d/shapes/api`, {
              method: "PATCH",
              json: { text: "Gateway" },
            });
            assert.strictEqual(patched.status, 200, JSON.stringify(patched.body));
            yield* Effect.promise(() =>
              until(
                async () =>
                  (await frame.locator('#world .shape[data-id="api"]').innerText()) === "Gateway",
                "the agent's text",
                30_000,
              ),
            );

            // A new note, then an arrow drawn from API to DB.
            yield* Effect.promise(async () => {
              await frame.locator("#add-note").click();
              await until(
                async () => (await frame.locator("#world .shape").count()) === 4,
                "the new note",
              );
            });
            const withNote = yield* waitShapes(
              site,
              id,
              (all) => Object.values(all).some((shape) => shape.kind === "note"),
              "the note document",
            );
            assert.strictEqual(Object.keys(withNote).length, 5);
            yield* Effect.promise(async () => {
              await frame.locator("#arrow").click();
              await tab.page.mouse.click(
                ...(Object.values(await centerOf(frame, '#world .shape[data-id="api"]')) as [
                  number,
                  number,
                ]),
              );
              await tab.page.mouse.click(
                ...(Object.values(await centerOf(frame, '#world .shape[data-id="db"]')) as [
                  number,
                  number,
                ]),
              );
              await until(async () => (await lineEnds(frame)).length === 2, "the second arrow");
            });
            const drawn = yield* waitShapes(
              site,
              id,
              (all) => Object.values(all).filter((shape) => shape.kind === "arrow").length === 2,
              "the arrow document",
            );
            assert.isTrue(
              Object.values(drawn).some(
                (shape) => shape.kind === "arrow" && shape.from === "api" && shape.to === "db",
              ),
            );

            // Recolour API, then delete it: its two arrows go with it.
            yield* Effect.promise(async () => {
              await tab.page.mouse.click(
                ...(Object.values(await centerOf(frame, '#world .shape[data-id="api"]')) as [
                  number,
                  number,
                ]),
              );
              await frame.locator('#fill [data-fill="green"]').click();
            });
            yield* waitShapes(site, id, (all) => all["api"]?.fill === "green", "the green fill");
            yield* Effect.promise(async () => {
              await until(
                async () =>
                  (
                    await frame.locator('#world .shape[data-id="api"]').getAttribute("class")
                  )?.includes("green") === true,
                "the green class",
              );
              await frame.locator("#delete").click();
              await until(
                async () => (await frame.locator('#world .shape[data-id="api"]').count()) === 0,
                "API gone",
              );
            });
            const left = yield* waitShapes(
              site,
              id,
              (all) =>
                !("api" in all) && Object.values(all).every((shape) => shape.kind !== "arrow"),
              "no API and no arrow",
            );
            assert.deepEqual(
              Object.keys(left)
                .filter((key) => left[key].kind === "box")
                .sort(),
              ["db", "web"],
            );
            yield* Effect.promise(async () => {
              await until(
                async () => (await lineEnds(frame)).length === 0,
                "no arrow on the board",
              );
              assert.deepEqual(tab.problems, []);
            });
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E54 saves a design as a real PNG, PDF and HTML, prints, and refuses a forged picture",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const { id, tab, frame } = yield* openThree(site, "E54", { scale: 2 }, true);
            yield* Effect.promise(async () => {
              const { page } = tab;
              await page.evaluate(() => {
                (window as any).__prints = 0;
                window.print = () => {
                  (window as any).__prints += 1;
                };
              });
              await frame.locator(h1Of("Main.html")).click();
              const box = await frame.locator(board("Main.html")).evaluate((el) => {
                const rect = el.getBoundingClientRect();
                return { width: rect.width, height: rect.height };
              });
              const png = await takeSave(page, "PNG image (2×)");
              assert.match(png.name, /\.png$/u);
              assert.deepEqual([...png.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
              // A picture is the picked board at twice its size on screen.
              const wide = png.bytes.readUInt32BE(16);
              const high = png.bytes.readUInt32BE(20);
              assert.isAtMost(Math.abs(wide - Math.ceil(box.width) * 2), 2);
              assert.isAtMost(Math.abs(high - Math.ceil(box.height) * 2), 2);
              assert.isAtMost(Math.abs(wide / high - 480 / 320), 0.05);
              const pdf = await takeSave(page, "PDF document");
              assert.match(pdf.name, /\.pdf$/u);
              assert.strictEqual(pdf.bytes.subarray(0, 8).toString("latin1"), "%PDF-1.4");
              assert.include(pdf.bytes.toString("latin1"), "/DCTDecode");
              assert.match(pdf.bytes.toString("latin1"), /\/Count 1\b/u);
              const html = await takeSave(page, "HTML file");
              assert.match(html.name, /\.html$/u);
              assert.match(html.bytes.toString("utf8"), /<!doctype html/iu);
              await page.click('button[aria-label="Save"]');
              await page.getByRole("button", { name: "Print" }).click();
              await until(
                async () => (await page.evaluate(() => (window as any).__prints)) === 1,
                "the print call",
              );
              assert.deepEqual(tab.problems, []);
            });
            assert.isAbove(Number(yield* headOf(site, id)), 0);
            for (const [label, reply] of Object.entries(SPOOFS)) {
              const spoof = yield* makeArtifact(
                site,
                "page",
                { "index.html": spoofHtml(reply) },
                `E54 spoof ${RUN}`,
              );
              const hostile = yield* openTab(site);
              yield* Effect.promise(async () => {
                const { page } = hostile;
                await page.goto(`${site.origin}/f/${spoof}`);
                await page.waitForSelector("#pb-frame", { timeout: 20_000 });
                let downloads = 0;
                page.on("download", () => {
                  downloads += 1;
                });
                await page.click('button[aria-label="Save"]');
                await page.getByRole("button", { name: "PNG image (2×)" }).click();
                const note = page.locator(".vnote");
                await note.waitFor({ timeout: 20_000 });
                assert.match(await note.innerText(), /^Save failed: /u, label);
                await sleep(500);
                assert.strictEqual(downloads, 0, `${label}: nothing was saved`);
              });
            }
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E55 a touch pinch zooms the canvas and the whiteboard, drags nothing, and a plain page uses browser zoom",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const site = yield* Site;
            const phone = { width: 390, height: 800, touch: true, mobile: true } as const;

            // Design canvas: the world grows, the browser does not, and no board moves.
            const designId = yield* typedArtifact(
              site,
              "design",
              threeFiles(),
              `E55 design ${RUN}`,
            );
            const designHead = yield* headOf(site, designId);
            const designTab = yield* openTab(site, phone);
            yield* Effect.promise(async () => {
              const frame = await openDesign(site, designTab, designId, 3);
              const before = await worldScale(frame);
              await pinch(
                designTab,
                () => centerOf(frame, board("Main.html")),
                40,
                330,
                async () => (await worldScale(frame)) > before * 1.5,
                "the canvas",
              );
              const after = await worldScale(frame);
              assert.isAbove(after, 2.5);
              assert.strictEqual(await viewportScale(designTab), 1);
              assert.deepEqual(designTab.problems, []);
            });
            yield* Effect.promise(() => sleep(1500));
            assert.strictEqual(yield* headOf(site, designId), designHead);
            assert.deepEqual(
              json(String(yield* fileOf(site, designId, "project/canvas.json"))),
              json(threeFiles()["project/canvas.json"] as string),
            );

            // Whiteboard: the same, and the shape under the fingers stays at x = 0.
            const boardId = yield* typedArtifact(site, "whiteboard", {}, `E55 board ${RUN}`);
            yield* putShape(site, boardId, "only", {
              kind: "box",
              x: 0,
              y: 0,
              w: 140,
              h: 60,
              text: "Only",
            });
            const boardHead = yield* headOf(site, boardId);
            const boardTab = yield* openTab(site, phone);
            yield* Effect.promise(async () => {
              const frame = await openFrame(site, boardTab, boardId, ".whiteboard-app #view");
              await until(
                async () => (await frame.locator("#world .shape").count()) === 1,
                "the shape",
              );
              const before = await worldScale(frame);
              await pinch(
                boardTab,
                () => centerOf(frame, '#world .shape[data-id="only"]'),
                30,
                330,
                async () => (await worldScale(frame)) > before * 1.5,
                "the whiteboard",
              );
              assert.isAbove(await worldScale(frame), 2.5);
              assert.strictEqual(await viewportScale(boardTab), 1);
              assert.deepEqual(boardTab.problems, []);
            });
            yield* Effect.promise(() => sleep(1500));
            assert.strictEqual(yield* headOf(site, boardId), boardHead);
            assert.strictEqual((yield* shapesOf(site, boardId))["only"]?.x, 0);

            // A plain page has no zoom of its own: the browser zooms.
            const plainId = yield* makeArtifact(
              site,
              "page",
              { "index.html": PLAIN_PAGE },
              `E55 plain ${RUN}`,
            );
            const plainTab = yield* openTab(site, phone);
            yield* Effect.promise(async () => {
              await plainTab.page.goto(`${site.origin}/f/${plainId}`);
              await plainTab.page.waitForSelector("#pb-frame", { timeout: 20_000 });
              assert.strictEqual(await viewportScale(plainTab), 1);
              await pinch(
                plainTab,
                async () => {
                  const frameBox = await plainTab.page.locator("#pb-frame").boundingBox();
                  assert.isNotNull(frameBox);
                  return {
                    x: (frameBox?.x ?? 0) + (frameBox?.width ?? 0) / 2,
                    y: (frameBox?.y ?? 0) + 120,
                  };
                },
                40,
                330,
                async () => (await viewportScale(plainTab)) > 2,
                "the page",
              );
            });
          }),
        ),
      { timeout: 90_000 },
    );
  });
});
