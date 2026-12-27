/// <reference lib="dom" />
/**
 * The unified artifact viewer on `/f/<ref>`, over a real `main.ts` child process and, for the
 * browser half, a real headless Chromium:
 *
 *  - the server draw of the chrome shows the owner chat only to an owner, in every role;
 *  - the shell page keeps its lease rules (a passive reader is read-only, a stranger gets no frame);
 *  - every bridge op reaches a real `/api/a/:ref/*` call, a path that climbs is refused before a
 *    request leaves, and a spoofed picture never becomes a download;
 *  - the chrome fits seven viewports, light and dark, with no overflow, overlap or wrap;
 *  - the version filmstrip, the comments, the owner chat and the live `doc` editor work in the page.
 *
 * Chromium tests skip when no browser is installed. Set `PRESSBED_CHROMIUM` to a binary, and
 * `PRESSBED_VIEWER_SHOTS` to a folder to keep the screenshots.
 */
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import { docEntryHtml } from "@pressbed/editors/doc-page";
import { buildArtifactFiles } from "../src/artifacts/bundle.ts";
import { makeApi } from "../src/artifacts/viewer/api.ts";
import { makeOps } from "../src/artifacts/viewer/ops.ts";
import type { Caps } from "../src/artifacts/viewer/ops.ts";
import { renderViewer } from "../src/artifacts/viewer/ssr.ts";
import type { ViewerProps } from "../src/artifacts/viewer/model.ts";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];
const PASSIVE_ARGS = [...SITE_ARGS, "--trust-tailscale-identity", "--tailscale-viewer"];
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

// --- Fixtures ----------------------------------------------------------------------------------

const pageHtml = (n: number): string => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Fixture</title>
<style>body{font:16px sans-serif;margin:0;padding:24px}</style></head>
<body><h1 id="hero">Hero heading v${n}</h1><p id="p2">Second paragraph</p>
<script src="/_/shot.js"></script>
<script>
window.__events = [];
window.__versions = [];
window.addEventListener("pressbed:version", function (event) { window.__versions.push(event.detail.version); });
</script></body></html>`;

/** A page that answers the shell's picture request itself, with whatever `reply` builds. */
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
  "PNG magic bytes over a broken body": `{ nonce: data.nonce, mime: "image/png", bytes: new Uint8Array([...${PNG_MAGIC}, 0, 0, 0, 13, 1, 2, 3, 4]).buffer }`,
  "a wrong nonce": `{ nonce: "x".repeat(24), mime: "image/png", bytes: new Uint8Array(${PNG_MAGIC}).buffer }`,
  "an SVG label": `{ nonce: data.nonce, mime: "image/svg+xml", bytes: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>") }`,
};

interface Made {
  readonly id: string;
}

/** Commit a site and mark it as an artifact of `type`. */
const makeArtifact = (
  server: Running,
  type: string,
  files: Readonly<Record<string, string>>,
  title = "Viewer demo",
) =>
  Effect.gen(function* () {
    for (const text of Object.values(files)) {
      const data = bytesOf(text);
      const stored = yield* api(server, `/api/blobs/${sha256(data)}`, {
        method: "PUT",
        bytes: data,
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.strictEqual(stored.status, 200);
    }
    const made = yield* api(server, "/api/sites", {
      json: {
        files: Object.entries(files).map(([path, text]) => ({
          path,
          sha256: sha256(bytesOf(text)),
        })),
        title,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* Effect.sync(() => {
      const db = new DatabaseSync(join(server.dir, "data", "pressbed.db"));
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE drafts SET artifact_type = ? WHERE draft_id = ?").run(type, id);
      db.close();
    });
    return { id } satisfies Made;
  });

const pageArtifact = (server: Running, title = "Viewer demo") =>
  makeArtifact(server, "page", { "index.html": pageHtml(1) }, title);

/** Add a version through the API, as an agent would. */
const addVersion = (server: Running, id: string, text: string, msg: string) =>
  Effect.gen(function* () {
    const list = yield* api(server, `/api/a/${id}/v`);
    const base = Number(list.body["head"]);
    return yield* api(server, `/api/a/${id}/v`, {
      json: { files: { "index.html": text }, msg, base },
    });
  });

/** The server-drawn chrome of a shell page: the bundle that follows it names every label. */
const chromeOf = (html: string): string => {
  const start = html.indexOf('id="pb-app"');
  const end = html.indexOf('id="pb-state"');
  assert.isAbove(start, 0);
  assert.isAbove(end, start);
  return html.slice(start, end);
};

const signIn = (server: Running) =>
  Effect.gen(function* () {
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const res = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: form({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: "contract-token-0123456789",
      }),
      headers: { ...FORM, Cookie: firstCookie(page) },
    });
    assert.strictEqual(res.status, 303);
    const pair = (res.headers["set-cookie"] ?? "")
      .split(/, (?=[A-Za-z_-]+=)/u)
      .map((line) => line.split(";")[0] ?? "")
      .find((item) => item.startsWith("pressbed_session=") && item.length > 17);
    assert.isDefined(pair);
    return String(pair);
  });

const shellOf = (server: Running, id: string, headers: Record<string, string>, proxy = false) =>
  send(server, `/f/${id}`, { accept: "text/html", token: null, headers, proxy });

const frameSrc = (html: string): string | undefined =>
  /<iframe[^>]*\ssrc="([^"]+)"/u.exec(html)?.[1]?.replaceAll("&amp;", "&");

// --- The server draw ---------------------------------------------------------------------------

const propsFor = (role: string, overrides: Partial<ViewerProps> = {}): ViewerProps => {
  const owner = role === "owner";
  const edit = owner || role === "admin" || role === "editor";
  return {
    ref: "d_demo",
    title: "Quarterly notes",
    type: "doc",
    role,
    head: 3,
    pinned: 0,
    canEdit: edit,
    canComment: edit || role === "commenter" || role === "interactor",
    canInteract: edit || role === "interactor",
    isOwner: owner,
    me: "reader",
    visibility: "private",
    ...overrides,
  };
};

const draw = (props: ViewerProps) =>
  Effect.gen(function* () {
    const markup = yield* renderViewer(props);
    assert.isDefined(markup);
    return String(markup?.html);
  });

describe("the viewer chrome draw", () => {
  it.effect("shows the owner chat to the owner and to nobody else", () =>
    Effect.gen(function* () {
      const owner = yield* draw(propsFor("owner"));
      assert.include(owner, "Agent chat");
      assert.include(owner, "Owner");
      for (const role of ["admin", "editor", "interactor", "commenter", "viewer"]) {
        const html = yield* draw(propsFor(role));
        assert.notInclude(html, "Agent chat", role);
        assert.notInclude(html, "Manage people and roles", role);
        assert.include(html, "Comments", role);
      }
    }),
  );

  it.effect("draws the back link, the type badge, the title and the actions in one bar", () =>
    Effect.gen(function* () {
      const html = yield* draw(propsFor("owner"));
      assert.include(html, 'href="/artifacts"');
      assert.include(html, "Back to artifacts");
      assert.include(html, "vtype");
      assert.include(html, "Quarterly notes");
      for (const label of ["Versions", "Save", "Export and share", "Fullscreen"]) {
        assert.include(html, label);
      }
      // The cut list: no status line, no code file names, no blueprint dressing.
      assert.notInclude(html, "vstatus");
      assert.notInclude(html, "blueprint");
      assert.notInclude(html, "crop");
    }),
  );

  it.effect("keeps a read-only title for a reader who cannot edit", () =>
    Effect.gen(function* () {
      const editable = yield* draw(propsFor("editor"));
      assert.match(editable, /<input[^>]*aria-label="Title"/u);
      const fixed = yield* draw(propsFor("viewer"));
      assert.notMatch(fixed, /<input[^>]*aria-label="Title"/u);
      assert.include(fixed, "Quarterly notes");
    }),
  );

  it.effect("names the snapshot and the way back when a past version is on show", () =>
    Effect.gen(function* () {
      const html = yield* draw(propsFor("editor", { pinned: 1 }));
      assert.include(html, "Viewing v1 · read-only snapshot. Comments and chats stay current.");
      assert.include(html, "Back to live");
      assert.include(html, "Restore v1");
      const live = yield* draw(propsFor("editor"));
      assert.notInclude(live, "read-only snapshot");
      const reader = yield* draw(propsFor("viewer", { pinned: 1 }));
      assert.include(reader, "read-only snapshot");
      assert.notInclude(reader, "Restore v1");
    }),
  );
});

// --- The shell page over HTTP ------------------------------------------------------------------

describe("the viewer page over HTTP", () => {
  it.layer(serverLayer({ args: PASSIVE_ARGS }), { timeout: 30_000 })("T-VIEWER", (it) => {
    it.effect("gives a signed-in owner the chrome, a frame lease and a CSRF key", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { id } = yield* pageArtifact(server);
        const cookie = yield* signIn(server);
        const res = yield* shellOf(server, id, { Cookie: cookie });
        assert.strictEqual(res.status, 200);
        assert.include(chromeOf(res.text), "Agent chat");
        assert.include(res.text, 'id="pb-frame"');
        assert.isDefined(frameSrc(res.text));
        assert.match(res.text, /data-csrf="[^"]{8,}"/u);
        assert.notInclude(res.text, "vstatus");
        assert.match(res.headers["content-security-policy"] ?? "", /script-src[^;]*'nonce-/u);
      }),
    );

    it.effect("gives a passive reader the viewer with no chat and no CSRF key", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { id } = yield* pageArtifact(server);
        const grant = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
          json: { type: "email", value: "reader@example.test", role: "viewer" },
        });
        assert.strictEqual(grant.status, 200);
        const res = yield* shellOf(
          server,
          id,
          { "Tailscale-User-Login": "reader@example.test" },
          true,
        );
        assert.strictEqual(res.status, 200, res.text.slice(0, 300));
        assert.isDefined(frameSrc(res.text));
        const chrome = chromeOf(res.text);
        assert.notInclude(chrome, "Agent chat");
        assert.notInclude(chrome, "Manage people and roles");
        assert.include(chrome, "Comments");
        assert.match(res.text, /data-csrf=""/u);
      }),
    );

    it.effect("gives a stranger no frame and no chrome", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { id } = yield* pageArtifact(server);
        const stranger = yield* shellOf(
          server,
          id,
          { "Tailscale-User-Login": "x@example.test" },
          true,
        );
        assert.isUndefined(frameSrc(stranger.text));
        assert.notInclude(stranger.text, 'id="pb-frame"');
        const anonymous = yield* shellOf(server, id, {});
        assert.isUndefined(frameSrc(anonymous.text));
      }),
    );

    it.effect("pins a past version with ?v=N and ignores a number out of range", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const { id } = yield* pageArtifact(server);
        assert.strictEqual((yield* addVersion(server, id, "<p>two</p>", "second")).status, 200);
        const cookie = yield* signIn(server);
        const open = (query: string) =>
          send(server, `/f/${id}${query}`, {
            accept: "text/html",
            token: null,
            headers: { Cookie: cookie },
          });
        const past = yield* open("?v=1");
        assert.include(chromeOf(past.text), "Viewing v1 · read-only snapshot");
        for (const bad of ["?v=2", "?v=9", "?v=0", "?v=-1", "?v=abc", "?v=1.5"]) {
          const live = yield* open(bad);
          assert.strictEqual(live.status, 200, bad);
          assert.notInclude(chromeOf(live.text), "read-only snapshot", bad);
        }
      }),
    );
  });
});

// --- Ops by role -------------------------------------------------------------------------------

/** The bridge ops of one reader, over a transport that records every request that leaves. */
const opsFor = (caps: Caps) => {
  const sent: Array<string> = [];
  const transport = (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    sent.push(`${init?.method ?? "GET"} ${String(url)}`);
    return Promise.resolve(Response.json({ error: "none" }, { status: 404 }));
  };
  const ops = makeOps({
    api: makeApi({ ref: "abc123", transport }),
    me: "reader@example.test",
    caps,
    hooks: {
      toast: () => undefined,
      resize: () => undefined,
      openLink: () => undefined,
      shot: () => Promise.resolve({ ok: false, error: "no frame" }),
      picked: () => undefined,
      live: () => undefined,
      follow: () => undefined,
    },
  });
  return { ops, sent };
};

const VIEWER: Caps = {
  role: "viewer",
  canEdit: false,
  canComment: false,
  canInteract: false,
  isOwner: false,
};
const COMMENTER: Caps = { ...VIEWER, role: "commenter", canComment: true };

describe("the bridge ops of a reader without write rights", () => {
  it.effect("stops every write before any request leaves", () =>
    Effect.promise(async () => {
      const { ops, sent } = opsFor(VIEWER);
      const writes: ReadonlyArray<readonly [string, ReadonlyArray<unknown>, string]> = [
        ["db.set", ["todos/a", { n: 1 }], "read-only"],
        ["db.update", ["todos/a", { n: 1 }], "read-only"],
        ["db.delete", ["todos/a"], "read-only"],
        ["artifact.write", [{ "x.txt": "y" }], "read-only"],
        ["artifact.rename", ["Mine now"], "read-only"],
        ["comment.picked", [{ selector: "#hero" }], "not allowed"],
      ];
      for (const [op, args, error] of writes) {
        assert.deepEqual(await ops.handle(op, args), { ok: false, error }, op);
      }
      assert.deepEqual(sent, []);
    }),
  );

  it.effect("lets a reader read, and answers a missing document as not found", () =>
    Effect.promise(async () => {
      const { ops, sent } = opsFor(VIEWER);
      assert.deepEqual(await ops.handle("db.get", ["missing"]), { ok: false, error: "not found" });
      assert.deepEqual(sent, ["GET /api/a/abc123/d/missing"]);
    }),
  );

  it.effect("lets a commenter point at the page but still not write", () =>
    Effect.promise(async () => {
      const { ops } = opsFor(COMMENTER);
      assert.deepEqual(await ops.handle("comment.picked", [{ selector: "#hero" }]), { ok: true });
      assert.deepEqual(await ops.handle("db.set", ["todos/a", 1]), {
        ok: false,
        error: "read-only",
      });
    }),
  );

  it.effect("refuses an unknown op and a climbing path with no request", () =>
    Effect.promise(async () => {
      const { ops, sent } = opsFor({
        ...VIEWER,
        role: "owner",
        canEdit: true,
        canComment: true,
        canInteract: true,
        isOwner: true,
      });
      assert.deepEqual(await ops.handle("admin.delete", []), { ok: false, error: "unknown op" });
      for (const path of ["../x", "a/../b", "%2e%2e/x", "a\\b"]) {
        const answer = await ops.handle("db.get", [path]);
        assert.isFalse(answer.ok, path);
      }
      assert.deepEqual(sent, []);
    }),
  );

  it.effect("blocks private prefixes and filters private rows from db.list", () =>
    Effect.promise(async () => {
      const sent: Array<string> = [];
      const transport = (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const href = String(url);
        sent.push(`${init?.method ?? "GET"} ${href}`);
        if (href.startsWith("/api/a/abc123/d?")) {
          return Promise.resolve(
            Response.json({
              docs: [
                { path: "rows/1", rev: 1 },
                { path: "_chats/s1", rev: 1 },
                { path: "_comments/c1", rev: 1 },
                { path: "users/other@example.test/view", rev: 1 },
                { path: "users/reader@example.test/view", rev: 1 },
              ],
            }),
          );
        }
        return Promise.resolve(Response.json({ doc: { path: href, rev: 1, data: { ok: true } } }));
      };
      const ops = makeOps({
        api: makeApi({ ref: "abc123", transport }),
        me: "reader@example.test",
        caps: {
          role: "owner",
          canEdit: true,
          canComment: true,
          canInteract: true,
          isOwner: true,
        },
        hooks: {
          toast: () => undefined,
          resize: () => undefined,
          openLink: () => undefined,
          shot: () => Promise.resolve({ ok: false, error: "no frame" }),
          picked: () => undefined,
          live: () => undefined,
          follow: () => undefined,
        },
      });
      for (const bad of ["_chats/", "_", "_comments/", "users/", "users/other@example.test/"]) {
        const answer = await ops.handle("db.list", [bad]);
        assert.deepEqual(answer, { ok: false, error: "private path" }, bad);
      }
      assert.deepEqual(sent, []);

      const listed = await ops.handle("db.list", [""]);
      assert.isTrue(listed.ok);
      const docs = (listed.value as { docs: ReadonlyArray<{ path: string }> }).docs;
      assert.deepEqual(
        docs.map((doc) => doc.path),
        ["rows/1", "users/reader@example.test/view"],
      );
      assert.isFalse(sent.some((line) => line.includes("_chats") || line.includes("_comments")));
      assert.isFalse(sent.some((line) => line.includes("other%40example.test")));
    }),
  );

  it.effect("sends the pinned version on artifact.read and reports it in artifact.info", () =>
    Effect.promise(async () => {
      const sent: Array<string> = [];
      const transport = (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const href = String(url);
        sent.push(`${init?.method ?? "GET"} ${href}`);
        if (href === "/api/a/abc123") {
          return Promise.resolve(
            Response.json({
              artifact: { id: "abc123", title: "Doc", type: "doc", head: 3, role: "owner" },
            }),
          );
        }
        if (href === "/api/a/abc123/v") {
          return Promise.resolve(
            Response.json({
              head: 3,
              versions: [
                { n: 1, files: { "project/doc.html": "sha-v1" } },
                {
                  n: 3,
                  files: { "project/doc.html": "sha-v3", "project/extra.html": "sha-extra" },
                },
              ],
            }),
          );
        }
        return Promise.resolve(Response.json({ content: "<p>v1 body</p>" }));
      };
      const ops = makeOps({
        api: makeApi({ ref: "abc123", transport }),
        me: "reader@example.test",
        pinned: 1,
        caps: VIEWER,
        hooks: {
          toast: () => undefined,
          resize: () => undefined,
          openLink: () => undefined,
          shot: () => Promise.resolve({ ok: false, error: "no frame" }),
          picked: () => undefined,
          live: () => undefined,
          follow: () => undefined,
        },
      });
      const info = await ops.handle("artifact.info", []);
      assert.isTrue(info.ok);
      assert.strictEqual((info.value as { version: number }).version, 1);
      assert.deepEqual((info.value as { files: ReadonlyArray<string> }).files, [
        "project/doc.html",
      ]);

      const read = await ops.handle("artifact.read", ["project/doc.html"]);
      assert.deepEqual(read, { ok: true, value: "<p>v1 body</p>" });
      assert.include(sent, "GET /api/a/abc123/f/project/doc.html?version=1");
    }),
  );
});

// --- Chromium ----------------------------------------------------------------------------------

const findChromium = (): string => {
  const explicit = process.env["PRESSBED_CHROMIUM"];
  if (explicit !== undefined && explicit !== "" && existsSync(explicit)) {
    return explicit;
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    const probe = spawnSync("which", [name], { encoding: "utf8" });
    const found = probe.stdout.trim();
    if (probe.status === 0 && found !== "" && existsSync(found)) {
      return found;
    }
  }
  if (existsSync("/usr/bin/chromium")) {
    return "/usr/bin/chromium";
  }
  return "/usr/bin/chromium";
};

const CHROMIUM = findChromium();
const SHOTS = process.env["PRESSBED_VIEWER_SHOTS"] ?? join(tmpdir(), "pressbed-viewer-audit");

class Chrome extends Context.Service<Chrome, Browser>()("pressbed/test/Chrome") {}

const chromeLayer = Layer.effect(
  Chrome,
  Effect.acquireRelease(
    Effect.promise(() =>
      chromium.launch({
        executablePath: CHROMIUM,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      }),
    ),
    (browser) => Effect.promise(() => browser.close()),
  ),
);

interface Tab {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly problems: Array<string>;
  /** Every answer with a 4xx or 5xx status, as `status url`. */
  readonly failed: Array<string>;
  readonly origin: string;
}

interface TabOptions {
  readonly width: number;
  readonly height: number;
  readonly scheme?: "light" | "dark";
  readonly cookie?: string;
}

const openTab = (server: Running, browser: Browser, options: TabOptions) =>
  Effect.acquireRelease(
    Effect.promise(async (): Promise<Tab> => {
      const touch = options.width <= 768 || options.height <= 420;
      const origin = `http://127.0.0.1:${server.port}`;
      const context = await browser.newContext({
        viewport: { width: options.width, height: options.height },
        colorScheme: options.scheme ?? "light",
        hasTouch: touch,
        acceptDownloads: true,
      });
      if (options.cookie !== undefined) {
        const [name = "", value = ""] = options.cookie.split("=");
        await context.addCookies([{ name, value, url: origin }]);
      }
      const page = await context.newPage();
      const problems: Array<string> = [];
      page.on("console", (message) => {
        if (message.type() === "error" && !message.location().url.endsWith("/favicon.ico")) {
          problems.push(`console: ${message.text()}`);
        }
      });
      // oxlint-disable-next-line executor/no-unknown-error-message -- Playwright hands a page's own error to a test listener: no typed failure exists here
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
      const failed: Array<string> = [];
      page.on("response", (response) => {
        if (response.status() >= 400) {
          failed.push(`${response.status()} ${response.url()}`);
        }
      });
      return { context, page, problems, failed, origin };
    }),
    (tab) => Effect.promise(() => tab.context.close()),
  );

const FRAME_WAIT = { timeout: 20_000 } as const;

/** Open the viewer and wait for the chrome and the sandboxed frame. */
const openViewer = async (tab: Tab, id: string, query = ""): Promise<Frame> => {
  await tab.page.goto(`${tab.origin}/f/${id}${query}`, { waitUntil: "domcontentloaded" });
  await tab.page.waitForSelector("html.js-ready", FRAME_WAIT);
  const handle = await tab.page.waitForSelector("#pb-frame", FRAME_WAIT);
  const frame = await handle.contentFrame();
  assert.isNotNull(frame);
  await (frame as Frame).waitForLoadState("load", FRAME_WAIT);
  return frame as Frame;
};

/** The sandboxed frame of a viewer that is already open (after a navigation inside it). */
const openViewerFrame = async (page: Page): Promise<Frame> => {
  await page.waitForSelector("html.js-ready", FRAME_WAIT);
  const handle = await page.waitForSelector("#pb-frame", FRAME_WAIT);
  const frame = await handle.contentFrame();
  assert.isNotNull(frame);
  await (frame as Frame).waitForLoadState("load", FRAME_WAIT);
  return frame as Frame;
};

interface Outcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

/** Call one capability function inside the sandboxed page, as the page's own code would. */
const inFrame = (
  frame: Frame,
  capability: string,
  name: string,
  args: ReadonlyArray<unknown> = [],
): Promise<Outcome> =>
  frame.evaluate<Outcome>(
    `window.pressbed.use(${JSON.stringify(capability)})[${JSON.stringify(name)}](...${JSON.stringify(args)}).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error: String(error && error.message) }),
    )`,
  );

/** The outline that the page's own runtime gives a flashed block: colour, width, offset, style. */
const flashOf = (frame: Frame): Promise<string> =>
  frame.evaluate<string>(
    `(() => { const style = getComputedStyle(document.querySelector("#p2")); return [style.outlineColor, style.outlineWidth, style.outlineOffset, style.outlineStyle].join("|"); })()`,
  );

const until = async (check: () => Promise<boolean>, what: string, wait = 15_000): Promise<void> => {
  const stop = Date.now() + wait;
  while (Date.now() < stop) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`timed out: ${what}`);
};

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface Measure {
  readonly overflow: number;
  readonly overlaps: ReadonlyArray<string>;
  readonly barHeight: number;
  readonly bandHeights: ReadonlyArray<number>;
  readonly strayed: ReadonlyArray<string>;
  readonly small: ReadonlyArray<string>;
  readonly bandOverflow: ReadonlyArray<number>;
  readonly shownLabels: number;
  readonly owner: (Box & { readonly clipped: boolean }) | null;
  readonly frame: Box | null;
  readonly rail: Box | null;
  readonly grip: boolean;
  readonly filmstrip: Box | null;
  readonly innerWidth: number;
  readonly innerHeight: number;
}

/** What the chrome looks like right now: the numbers behind every layout rule. */
const measure = (page: Page): Promise<Measure> =>
  page.evaluate((): Measure => {
    const box = (element: Element | null): Box | null => {
      if (element === null) {
        return null;
      }
      const r = element.getBoundingClientRect();
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    };
    const shown = (element: Element): boolean => {
      const r = element.getBoundingClientRect();
      const s = getComputedStyle(element);
      return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none";
    };
    const nameOf = (element: Element): string =>
      (element.getAttribute("aria-label") ?? element.textContent ?? element.tagName)
        .trim()
        .slice(0, 30);
    const controls = [...document.querySelectorAll(".vbar a, .vbar button, .vbar input")].filter(
      shown,
    );
    const overlaps: Array<string> = [];
    for (let i = 0; i < controls.length; i += 1) {
      for (let j = i + 1; j < controls.length; j += 1) {
        const a = controls[i]!.getBoundingClientRect();
        const b = controls[j]!.getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 1 && h > 1) {
          overlaps.push(`${nameOf(controls[i]!)} x ${nameOf(controls[j]!)}`);
        }
      }
    }
    const bands = [...document.querySelectorAll(".vband")];
    const strayed: Array<string> = [];
    for (const control of controls) {
      const r = control.getBoundingClientRect();
      const home = bands.find((band) => band.contains(control)) ?? document.querySelector(".vbar");
      const b = home?.getBoundingClientRect();
      if (b !== undefined && (r.top < b.top - 1 || r.bottom > b.bottom + 1)) {
        strayed.push(nameOf(control));
      }
    }
    const small = controls
      .filter((control) => control.tagName !== "INPUT")
      .filter((control) => {
        const r = control.getBoundingClientRect();
        return Math.min(r.width, r.height) < 43.5;
      })
      .map(nameOf);
    const owner = document.querySelector(".vowner");
    const ownerBox = box(owner);
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      overlaps,
      barHeight: document.querySelector(".vbar")?.getBoundingClientRect().height ?? 0,
      bandHeights: bands.map((band) => band.getBoundingClientRect().height),
      strayed,
      small,
      bandOverflow: bands.map((band) => band.scrollWidth - band.clientWidth),
      shownLabels: [...document.querySelectorAll(".vband .vlabel")].filter(
        (label) => label.getBoundingClientRect().width > 1,
      ).length,
      owner:
        owner === null || ownerBox === null
          ? null
          : {
              ...ownerBox,
              clipped:
                owner.scrollWidth > owner.clientWidth + 1 ||
                ownerBox.right > window.innerWidth + 0.5 ||
                ownerBox.left < -0.5,
            },
      frame: box(document.querySelector("#pb-frame")),
      rail: box(document.querySelector(".pb-inspector")),
      grip: (() => {
        const grip = document.querySelector(".vgrip");
        return grip !== null && getComputedStyle(grip).display !== "none";
      })(),
      filmstrip: box(document.querySelector(".vfilm")),
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  });

const VIEWPORTS: ReadonlyArray<readonly [number, number]> = [
  [360, 800],
  [382, 580],
  [390, 844],
  [594, 368],
  [768, 1024],
  [951, 900],
  [1280, 800],
];

const saveShot = async (page: Page, name: string): Promise<void> => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

const LONG = { timeout: 120_000 } as const;

describe("the viewer in Chromium", () => {
  it.layer(Layer.mergeAll(serverLayer({ args: SITE_ARGS }), chromeLayer), { timeout: 60_000 })(
    "T-VIEWER-UI",
    (it) => {
      for (const [width, height] of VIEWPORTS) {
        it.effect(
          `fits ${width}x${height} in light and dark`,
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const server = yield* Server;
                const browser = yield* Chrome;
                const { id } = yield* pageArtifact(
                  server,
                  "A long title for the viewer chrome check",
                );
                assert.strictEqual(
                  (yield* addVersion(server, id, pageHtml(2), "second")).status,
                  200,
                );
                assert.strictEqual(
                  (yield* addVersion(server, id, pageHtml(3), "third")).status,
                  200,
                );
                const cookie = yield* signIn(server);
                for (const scheme of ["light", "dark"] as const) {
                  const tab = yield* openTab(server, browser, { width, height, scheme, cookie });
                  yield* Effect.promise(async () => {
                    const { page } = tab;
                    await openViewer(tab, id);
                    await page.waitForSelector(".vtick", FRAME_WAIT);
                    const tag = `${width}x${height} ${scheme}`;
                    const dark = await page.evaluate(
                      () => matchMedia("(prefers-color-scheme: dark)").matches,
                    );
                    assert.strictEqual(dark, scheme === "dark", tag);
                    const closed = await measure(page);
                    assert.isAtMost(closed.overflow, 0, `${tag}: sideways scroll`);
                    assert.deepEqual(closed.overlaps, [], `${tag}: controls overlap`);
                    assert.deepEqual(closed.strayed, [], `${tag}: a control left its band`);
                    for (const spill of closed.bandOverflow) {
                      assert.isAtMost(spill, 0, `${tag}: a band scrolls sideways`);
                    }
                    if (closed.owner !== null) {
                      assert.isFalse(closed.owner.clipped, `${tag}: the Owner pill is clipped`);
                    }
                    assert.isNotNull(closed.filmstrip, `${tag}: no filmstrip`);
                    assert.isAtLeast(
                      closed.filmstrip?.height ?? 0,
                      width <= 1024 || height <= 420 ? 43.5 : 35.5,
                    );
                    if (width >= 1025) {
                      assert.isAtMost(closed.barHeight, 57, `${tag}: one 56px bar`);
                      assert.strictEqual(closed.bandHeights.length, 2);
                      assert.isAbove(closed.shownLabels, 0, `${tag}: desktop shows labels`);
                    } else {
                      for (const band of closed.bandHeights) {
                        assert.isAtMost(band, 49, `${tag}: a band wraps`);
                      }
                      assert.deepEqual(closed.small, [], `${tag}: touch targets under 44px`);
                    }
                    if (width <= 600) {
                      assert.strictEqual(closed.shownLabels, 0, `${tag}: phone bar is icon-only`);
                    }
                    await saveShot(page, `${tag.replace(" ", "-")}`);

                    // Open the comments rail and look again.
                    await page.click('button[title="Comments"]');
                    await page.waitForSelector(".pb-inspector", FRAME_WAIT);
                    const opened = await measure(page);
                    assert.isAtMost(opened.overflow, 0, `${tag}: sideways scroll with the rail`);
                    const rail = opened.rail;
                    assert.isNotNull(rail, tag);
                    if (width <= 767 && height <= 420) {
                      // Landscape phone: docked on the right, the page stays beside it.
                      assert.isAtLeast(rail?.right ?? 0, width - 1, `${tag}: rail docks right`);
                      assert.isAtMost(rail?.width ?? 999, 321, `${tag}: rail width`);
                      assert.isFalse(opened.grip, `${tag}: no drag handle`);
                      assert.isAtMost(
                        opened.frame?.right ?? 999,
                        (rail?.left ?? 0) + 1,
                        `${tag}: page beside rail`,
                      );
                      assert.isAtLeast(opened.frame?.width ?? 0, 240, `${tag}: page stays visible`);
                    } else if (width <= 600) {
                      assert.isTrue(opened.grip, `${tag}: bottom sheet grip`);
                      assert.isAtMost(
                        rail?.height ?? 9999,
                        height * 0.85 + 1,
                        `${tag}: sheet height`,
                      );
                      assert.isAtLeast(
                        rail?.bottom ?? 0,
                        height - 1,
                        `${tag}: sheet sits at the bottom`,
                      );
                    } else if (width <= 1024) {
                      assert.isAtMost(rail?.width ?? 999, 361, `${tag}: overlay width`);
                    } else {
                      assert.strictEqual(Math.round(rail?.width ?? 0), 360, `${tag}: docked 360`);
                    }
                    await saveShot(page, `${tag.replace(" ", "-")}-comments`);
                    assert.deepEqual(tab.problems, [], tag);
                  });
                }
              }),
            ),
          LONG,
        );
      }

      const ownerTab = (
        server: Running,
        browser: Browser,
        size: readonly [number, number] = [1280, 800],
      ) =>
        Effect.gen(function* () {
          const cookie = yield* signIn(server);
          return yield* openTab(server, browser, { width: size[0], height: size[1], cookie });
        });

      it.effect(
        "walks the filmstrip, pins a snapshot and restores it as a new live version",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const { id } = yield* pageArtifact(server);
              assert.strictEqual(
                (yield* addVersion(server, id, pageHtml(2), "second pass")).status,
                200,
              );
              assert.strictEqual(
                (yield* addVersion(server, id, pageHtml(3), "third pass")).status,
                200,
              );
              const tab = yield* ownerTab(server, browser);
              yield* Effect.promise(async () => {
                const { page } = tab;
                const frame = await openViewer(tab, id);
                const ticks = page.locator("nav.vfilm a.vtick");
                await until(async () => (await ticks.count()) === 3, "three ticks");
                assert.strictEqual(await ticks.nth(2).getAttribute("data-live"), "true");
                assert.strictEqual(
                  await ticks.nth(2).getAttribute("aria-label"),
                  "Version 3 (live)",
                );
                assert.strictEqual(await ticks.nth(0).getAttribute("data-live"), null);
                assert.include((await ticks.nth(1).getAttribute("title")) ?? "", "second pass");
                assert.strictEqual(await frame.locator("#hero").innerText(), "Hero heading v3");
                assert.strictEqual(await page.locator(".vbanner").count(), 0);

                // Step back to v1: a read-only snapshot, with the way home.
                await ticks.nth(0).click();
                await page.waitForURL(/\?v=1$/u, FRAME_WAIT);
                await page.waitForSelector(".vbanner", FRAME_WAIT);
                assert.include(
                  await page.locator(".vbanner").innerText(),
                  "Viewing v1 · read-only snapshot. Comments and chats stay current.",
                );
                const past = await openViewerFrame(page);
                assert.strictEqual(await past.locator("#hero").innerText(), "Hero heading v1");
                assert.strictEqual(
                  await page.locator("nav.vfilm a.vtick").nth(0).getAttribute("data-selected"),
                  "true",
                );
                assert.strictEqual(
                  await page.locator("nav.vfilm a.vtick").nth(0).getAttribute("data-live"),
                  null,
                );

                // Restore asks first, names the number, and then adds a version at the head.
                await page.locator(".vbanner").getByRole("button", { name: "Restore v1" }).click();
                assert.include(
                  await page.locator(".vbanner .vconfirm").innerText(),
                  "Restore v1 as v4 live?",
                );
                await page
                  .locator(".vbanner .vconfirm")
                  .getByRole("button", { name: "Restore", exact: true })
                  .click();
                await page.waitForURL(new RegExp(`/f/${id}$`, "u"), FRAME_WAIT);
                const live = await openViewerFrame(page);
                await until(
                  async () => (await page.locator("nav.vfilm a.vtick").count()) === 4,
                  "four ticks",
                );
                assert.strictEqual(await live.locator("#hero").innerText(), "Hero heading v1");
                assert.strictEqual(
                  await page.locator("nav.vfilm a.vtick").nth(3).getAttribute("data-live"),
                  "true",
                );
                assert.deepEqual(tab.problems, []);
              });
              const head = yield* api(server, `/api/a/${id}/v`);
              assert.strictEqual(head.body["head"], 4);
            }),
          ),
        LONG,
      );

      it.effect(
        "comments: post, point at the page, flash the spot, reply, resolve and ask an agent",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const { id } = yield* pageArtifact(server);
              const tab = yield* ownerTab(server, browser);
              yield* Effect.promise(async () => {
                const { page } = tab;
                const frame = await openViewer(tab, id);
                await page.click('button[title="Comments"]');
                await page.waitForSelector(".pb-inspector", FRAME_WAIT);

                // A plain comment, then a reply, then resolve and reopen.
                await page.fill('textarea[aria-label="New comment"]', "First thought");
                await page.click('button[aria-label="Post comment"]');
                const cards = page.locator("li.vc");
                await until(async () => (await cards.count()) === 1, "one comment");
                assert.include(await cards.first().innerText(), "First thought");
                assert.strictEqual(
                  await page.locator('button[title="Comments"]').getAttribute("aria-label"),
                  "Comments, 1 open",
                );
                await cards.first().getByRole("button", { name: "Reply" }).click();
                await cards.first().locator('textarea[aria-label="Reply"]').fill("A reply");
                await cards.first().getByRole("button", { name: "Send reply" }).click();
                await until(
                  async () => (await cards.first().innerText()).includes("A reply"),
                  "the reply",
                );
                await cards.first().getByRole("button", { name: "Resolve" }).click();
                await until(
                  async () => (await cards.first().getAttribute("data-resolved")) === "true",
                  "resolved",
                );
                await cards.first().getByRole("button", { name: "Reopen" }).click();
                await until(
                  async () => (await cards.first().getAttribute("data-resolved")) !== "true",
                  "reopened",
                );

                // No agent is subscribed: the send button is off and says why.
                const send = cards.first().getByRole("button", { name: "Send to agent" });
                assert.isTrue(await send.isDisabled());
                assert.include(
                  await cards.first().innerText(),
                  "No agent is subscribed, so nothing can take this yet.",
                );

                // Point at a paragraph in the sandboxed page: the comment carries that spot.
                await page.getByRole("button", { name: "Point at something" }).click();
                await frame.locator('html[data-pb-picking="1"]').waitFor(FRAME_WAIT);
                await frame.locator("#p2").click();
                await until(
                  async () =>
                    (await page.locator(".vanchor, .vpick").count()) > 0 ||
                    (await page.getByText("Second paragraph").count()) > 0,
                  "the picked spot",
                  20_000,
                );
                await page.fill('textarea[aria-label="New comment"]', "About the second paragraph");
                await page.click('button[aria-label="Post comment"]');
                await until(async () => (await cards.count()) === 2, "two comments");

                // Show the spot: the quoted block flashes amber, 3px, offset 4px.
                const quote = page.locator("li.vc .vquote").first();
                await quote.click();
                await until(
                  async () => (await flashOf(frame)) === "rgb(245, 158, 11)|3px|4px|solid",
                  "the amber flash",
                  5000,
                );
                assert.deepEqual(tab.problems, []);
              });
              const listed = yield* api(server, `/api/a/${id}/comments`);
              assert.match(JSON.stringify(listed.body), /#p2|Second paragraph/u);
            }),
          ),
        LONG,
      );

      it.effect(
        "gives the owner an agent chat tab with machine status and a composer",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const { id } = yield* pageArtifact(server);
              const tab = yield* ownerTab(server, browser);
              yield* Effect.promise(async () => {
                const { page } = tab;
                await openViewer(tab, id);
                await page.click('button[title="Agent chat"]');
                await page.waitForSelector(".pb-inspector", FRAME_WAIT);
                const tabs = await page.locator('.pb-inspector [role="tab"]').allInnerTexts();
                assert.deepEqual(
                  tabs.map((text) => text.trim()),
                  ["Comments", "Agent chat"],
                );
                await until(
                  async () =>
                    (await page.locator(".vmachine").innerText()).includes(
                      "No agent machine is online",
                    ),
                  "machine status",
                );
                assert.strictEqual(
                  await page.locator(".vmachine").getAttribute("data-online"),
                  "false",
                );
                // With no machine to take a message, the composer takes text but cannot send it.
                await page.fill('textarea[aria-label="Message to the agent"]', "Hello agent");
                assert.isTrue(await page.getByRole("button", { name: /^Send\b/u }).isDisabled());
                assert.strictEqual(
                  await page.locator('textarea[aria-label="Message to the agent"]').inputValue(),
                  "Hello agent",
                );
                assert.isAbove(
                  await page.getByRole("button", { name: "+ New session" }).count(),
                  0,
                );
                await saveShot(page, "1280x800-owner-chat");
                assert.deepEqual(tab.problems, []);
              });
            }),
          ),
        LONG,
      );

      it.effect(
        "answers every bridge op with a real call and refuses a path that climbs",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const { id } = yield* pageArtifact(server);
              const tab = yield* ownerTab(server, browser);
              const urls: Array<string> = [];
              tab.page.on("request", (request) => urls.push(request.url()));
              yield* Effect.promise(async () => {
                const { page } = tab;
                const frame = await openViewer(tab, id);
                const ok = async (cap: string, name: string, ...args: Array<unknown>) => {
                  const out = await inFrame(frame, cap, name, args);
                  assert.isTrue(out.ok, `${cap}.${name}: ${out.error}`);
                  return out.value;
                };
                const bad = async (
                  cap: string,
                  name: string,
                  args: Array<unknown>,
                  want: RegExp,
                ) => {
                  const out = await inFrame(frame, cap, name, args);
                  assert.isFalse(out.ok, `${cap}.${name} must fail`);
                  assert.match(out.error ?? "", want, `${cap}.${name}`);
                };

                const caps = (await ok("sys", "caps")) as ReadonlyArray<string>;
                for (const name of [
                  "sys",
                  "user",
                  "db",
                  "artifact",
                  "comment",
                  "link",
                  "shot",
                  "resize",
                  "toast",
                ]) {
                  assert.include(caps, name);
                }
                const me = (await ok("user", "me")) as Record<string, unknown>;
                assert.strictEqual(me["role"], "owner");
                assert.strictEqual(me["isOwner"], true);
                assert.strictEqual(me["canEdit"], true);

                const info = (await ok("artifact", "info")) as Record<string, unknown>;
                assert.strictEqual(info["type"], "page");
                assert.strictEqual(info["version"], 1);
                assert.strictEqual(info["role"], "owner");
                assert.include(info["files"] as ReadonlyArray<string>, "index.html");
                assert.include(
                  String(await ok("artifact", "read", "index.html")),
                  "Hero heading v1",
                );

                // Documents: set, get, a stale write, update, list, delete.
                const first = (await ok("db", "set", "todos/a", { n: 1 })) as Record<
                  string,
                  unknown
                >;
                assert.isNumber(first["rev"]);
                const got = (await ok("db", "get", "todos/a")) as Record<string, unknown>;
                assert.deepEqual(got["data"], { n: 1 });
                await bad(
                  "db",
                  "set",
                  ["todos/a", { n: 9 }, { ifMatch: 0 }],
                  /conflict|409|exist/iu,
                );
                await ok("db", "set", "todos/a", { n: 2 }, { ifMatch: got["rev"] });
                await ok("db", "update", "todos/a", { m: 3 });
                assert.deepEqual(
                  ((await ok("db", "get", "todos/a")) as Record<string, unknown>)["data"],
                  { n: 2, m: 3 },
                );
                const listed = (await ok("db", "list", "todos/")) as {
                  docs: ReadonlyArray<Record<string, unknown>>;
                };
                assert.lengthOf(listed.docs, 1);
                assert.deepEqual(listed.docs[0]?.["data"], { n: 2, m: 3 });
                await ok("db", "delete", "todos/a");
                await bad("db", "get", ["todos/a"], /not found/iu);

                // A stale artifact write is a conflict; a fresh one adds a version.
                const wrote = (await ok(
                  "artifact",
                  "write",
                  { "notes.txt": "one" },
                  { base: 1, msg: "notes" },
                )) as Record<string, unknown>;
                assert.strictEqual(wrote["version"], 2);
                await bad("artifact", "write", [{ "notes.txt": "two" }, { base: 1 }], /conflict/iu);
                assert.strictEqual(String(await ok("artifact", "read", "notes.txt")), "one");

                // Rename shows in the bar.
                await ok("artifact", "rename", "Renamed by the page");
                await until(
                  async () =>
                    (await page.locator("input.vtitle").inputValue()) === "Renamed by the page",
                  "the new title",
                );

                // Paths that climb, hide or sprawl never leave the frame as a request.
                const before = urls.length;
                await bad("db", "get", ["../x"], /bad path/iu);
                await bad("db", "get", ["a/../b"], /bad path/iu);
                await bad("db", "set", ["a/../../b", 1], /bad path/iu);
                await bad("db", "get", [".hidden"], /bad path|private/iu);
                await bad("db", "get", ["_system/x"], /bad path|private/iu);
                await bad("db", "get", ["a".repeat(600)], /bad path/iu);
                await bad("db", "list", ["../"], /bad path/iu);
                await bad("artifact", "read", ["../../etc/passwd"], /bad path/iu);
                await bad("artifact", "write", [{ "../evil": "x" }], /bad path/iu);
                await bad("db", "subscribe", ["../x"], /bad path/iu);
                const sent = urls.slice(before).filter((url) => url.includes("/api/"));
                assert.deepEqual(sent, [], "no refused op became a request");
                for (const url of urls) {
                  assert.notMatch(url, /\/\.\.(\/|$)|%2e%2e/iu, url);
                }

                // Small ops: size, toast, links.
                await bad("resize", "call", [-5], /bad height/iu);
                await ok("resize", "call", 320);
                await ok("toast", "call", "hello from the page");
                await until(
                  async () =>
                    (await page.locator("#pb-toast").innerText()).includes("hello from the page"),
                  "toast",
                );
                await bad("link", "open", ["javascript:alert(1)"], /bad link/iu);
                await bad("link", "open", ["data:text/html,hi"], /bad link/iu);
                assert.strictEqual(await page.locator(".linkbar").count(), 0);
                await ok("link", "open", "https://example.com/some/path");
                const link = page.locator(".linkbar a").first();
                await link.waitFor(FRAME_WAIT);
                assert.strictEqual(
                  await link.getAttribute("href"),
                  "https://example.com/some/path",
                );
                assert.strictEqual(await link.getAttribute("target"), "_blank");
                assert.strictEqual(await link.getAttribute("rel"), "noopener noreferrer");
                assert.strictEqual(page.url().includes("example.com"), false);

                // A frame cannot name an op it was never given.
                const stray = await frame.evaluate<string>(
                  `window.pressbed.use("admin").delete === undefined ? "none" : "leak"`,
                );
                assert.strictEqual(stray, "none");
                // The refused and conflicting calls above answer 404 or 409 on purpose; the browser
                // logs each one. Nothing else may reach the console.
                assert.deepEqual(
                  tab.problems.filter(
                    (line) => !line.startsWith("console: Failed to load resource"),
                  ),
                  [],
                );
                assert.deepEqual(
                  tab.failed
                    .map((line) => line.split(" ")[0])
                    .filter((code) => code !== "404" && code !== "409"),
                  [],
                );
              });
            }),
          ),
        LONG,
      );

      it.effect(
        "forwards live document and version events from the server to the frame and the chrome",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const { id } = yield* pageArtifact(server);
              const tab = yield* ownerTab(server, browser);
              const frame = yield* Effect.promise(async () => {
                const frame = await openViewer(tab, id);
                await frame.evaluate(
                  `window.pressbed.use("db").subscribe("todos/", (event) => window.__events.push(event)).then(() => window.pressbed.use("artifact").live())`,
                );
                return frame;
              });
              // An agent writes through the API, outside the browser.
              const put = yield* api(server, `/api/a/${id}/d/todos/z`, {
                method: "PUT",
                json: { n: 2 },
              });
              assert.strictEqual(put.status, 200, JSON.stringify(put.body));
              assert.strictEqual(
                (yield* addVersion(server, id, pageHtml(2), "agent pass")).status,
                200,
              );
              yield* Effect.promise(async () => {
                await until(
                  async () =>
                    JSON.stringify(
                      await frame.evaluate<ReadonlyArray<unknown>>("window.__events"),
                    ).includes("todos/z"),
                  "the document event",
                );
                await until(
                  async () =>
                    (await frame.evaluate<ReadonlyArray<number>>("window.__versions")).includes(2),
                  "the version event in the frame",
                );
                await until(
                  async () => (await tab.page.locator("nav.vfilm a.vtick").count()) === 2,
                  "the new tick",
                );
                assert.strictEqual(
                  await tab.page.locator("nav.vfilm a.vtick").nth(1).getAttribute("data-live"),
                  "true",
                );
                assert.deepEqual(tab.problems, []);
              });
            }),
          ),
        LONG,
      );

      it.effect(
        "saves a real PNG and a real PDF from the sandboxed page",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const { id } = yield* pageArtifact(server, "Viewer demo");
              const tab = yield* ownerTab(server, browser);
              yield* Effect.promise(async () => {
                const { page } = tab;
                await openViewer(tab, id);
                const take = async (item: string): Promise<{ name: string; bytes: Buffer }> => {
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
                const png = await take("PNG image (2×)");
                assert.strictEqual(png.name, "viewer-demo.png");
                assert.deepEqual([...png.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
                const pdf = await take("PDF document");
                assert.strictEqual(pdf.name, "viewer-demo.pdf");
                assert.strictEqual(pdf.bytes.subarray(0, 8).toString("latin1"), "%PDF-1.4");
                const html = await take("HTML file");
                assert.strictEqual(html.name, "viewer-demo.html");
                assert.include(html.bytes.toString("utf8"), "Hero heading v1");
                assert.deepEqual(tab.problems, []);
              });
            }),
          ),
        LONG,
      );

      for (const [label, reply] of Object.entries(SPOOFS)) {
        it.effect(
          `refuses a spoofed picture: ${label}`,
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const server = yield* Server;
                const browser = yield* Chrome;
                const { id } = yield* makeArtifact(server, "page", {
                  "index.html": spoofHtml(reply),
                });
                const tab = yield* ownerTab(server, browser);
                yield* Effect.promise(async () => {
                  const { page } = tab;
                  await openViewer(tab, id);
                  let downloads = 0;
                  page.on("download", () => {
                    downloads += 1;
                  });
                  await page.click('button[aria-label="Save"]');
                  await page.getByRole("button", { name: "PNG image (2×)" }).click();
                  const note = page.locator(".vnote");
                  await note.waitFor(FRAME_WAIT);
                  assert.match(await note.innerText(), /^Save failed: /u);
                  await new Promise((resolve) => setTimeout(resolve, 500));
                  assert.strictEqual(downloads, 0, "nothing was saved");
                });
              }),
            ),
          LONG,
        );
      }

      it.effect(
        "opens and saves the live doc editor inside the viewer frame",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Server;
              const browser = yield* Chrome;
              const bundle = [...buildArtifactFiles().keys()].find((name) =>
                name.startsWith("types/doc."),
              );
              assert.isDefined(bundle);
              const { id } = yield* makeArtifact(
                server,
                "doc",
                { "index.html": docEntryHtml(String(bundle)) },
                "A document",
              );
              const tab = yield* ownerTab(server, browser);
              yield* Effect.promise(async () => {
                const { page } = tab;
                const frame = await openViewer(tab, id);
                const surface = frame.locator('[contenteditable="true"]').first();
                await surface.waitFor(FRAME_WAIT);
                const typed = "Written inside the viewer";
                await until(async () => {
                  await surface.click();
                  await page.keyboard.type(typed);
                  return (await surface.innerText()).includes(typed);
                }, "the typed text");
                await until(
                  async () => (await page.locator("nav.vfilm a.vtick").count()) >= 2,
                  "the editor's save",
                  30_000,
                );
                await until(
                  async () => (await frame.locator("body").innerText()).includes("Saved · v"),
                  "the saved status",
                  30_000,
                );
                await saveShot(page, "1280x800-doc-editor");
              });
              const head = yield* api(server, `/api/a/${id}/v`);
              assert.isAbove(Number(head.body["head"]), 1);
              // A new document has no file yet: its one 404 is the editor's first look. The
              // browser also names a focus rule for the editor's own autofocus in a sandboxed frame.
              assert.deepEqual(
                tab.failed.map((line) => line.replace(/^(\d+) \S*\/api\/a\/\S+?\/f\//u, "$1 ")),
                ["404 project/doc.html"],
              );
              assert.deepEqual(
                tab.problems.filter(
                  (line) =>
                    !line.startsWith("console: Failed to load resource") &&
                    !line.includes("focus-without-user-activation"),
                ),
                [],
              );
            }),
          ),
        LONG,
      );
    },
  );
});
