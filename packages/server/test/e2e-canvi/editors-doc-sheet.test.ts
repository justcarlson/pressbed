/**
 * Suite 5: the doc and sheet editors, driven by hand in real Chromium inside the `/f/<ref>` viewer
 * frame. One server with the content-site listener runs the whole suite.
 */
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer, Result } from "effect";
import { readZip } from "@pressbed/export-static/zip";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { docEntryHtml } from "@pressbed/editors/doc-page";
import { designEntryHtml } from "@pressbed/editors/design-page";
import { sheetEntryHtml } from "@pressbed/editors/sheet-page";
import { slidesEntryHtml } from "@pressbed/editors/slides";
import { whiteboardEntryHtml } from "@pressbed/editors/whiteboard";
import { buildArtifactFiles } from "../../src/artifacts/bundle.ts";
import { api, csrfOf, firstCookie, send, startServer, TOKEN } from "../support/blackbox.ts";
import { launchBrowser } from "./support/harness.ts";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Running } from "../support/blackbox.ts";
import type { Browser, Frame, Page } from "playwright-core";

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];

type EditorType = "doc" | "sheet" | "whiteboard" | "design" | "slides";

interface SiteWorld {
  readonly server: Running;
  readonly origin: string;
  readonly cookie: string;
  readonly browser: Browser;
}
class Site extends Context.Service<Site, SiteWorld>()("pressbed/e2e/Site") {}

const signIn = (server: Running) =>
  Effect.gen(function* () {
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const res = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: new URLSearchParams({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: TOKEN,
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: firstCookie(page),
      },
    });
    assert.strictEqual(res.status, 303);
    const pair = (res.headers["set-cookie"] ?? "")
      .split(/, (?=[A-Za-z_-]+=)/u)
      .map((line) => line.split(";")[0] ?? "")
      .find((item) => item.startsWith("pressbed_session=") && item.length > 17);
    assert.isDefined(pair);
    return String(pair);
  });

const siteLayer = Layer.effect(
  Site,
  Effect.gen(function* () {
    const server = yield* startServer({ args: SITE_ARGS });
    const cookie = yield* signIn(server);
    const browser = yield* launchBrowser;
    return { server, origin: `http://127.0.0.1:${server.port}`, cookie, browser };
  }),
);

/** The hashed editor bundles, named the way the server names them (the build is byte-stable). */
const BUNDLES: ReadonlyMap<EditorType, string> = (() => {
  const names = [...buildArtifactFiles().keys()];
  const found = new Map<EditorType, string>();
  for (const type of ["doc", "sheet", "whiteboard", "design", "slides"] as const) {
    const name = names.find((key) =>
      new RegExp(`^types/${type}\\.[0-9a-f]{8}\\.js$`, "u").test(key),
    );
    assert.isDefined(name, type);
    found.set(type, String(name));
  }
  return found;
})();

const ENTRY_PAGES: Record<EditorType, (bundle: string, title: string, csv: string) => string> = {
  doc: (bundle, title) => docEntryHtml(bundle, title),
  sheet: (bundle, title, csv) => sheetEntryHtml(bundle, title, csv),
  whiteboard: (bundle, title) => whiteboardEntryHtml(bundle, title),
  design: (bundle, title) => designEntryHtml(bundle, title),
  slides: (bundle, title) => slidesEntryHtml(bundle, title),
};

const entryFor = (type: EditorType, title: string, csv = ""): string =>
  ENTRY_PAGES[type](BUNDLES.get(type) ?? "", title, csv);

/** A signed-in browser context that records every uncaught page error and console exception. */
interface Session {
  readonly page: Page;
  readonly errors: Array<string>;
  readonly close: () => Promise<void>;
}

const openSession = (site: SiteWorld) =>
  Effect.promise(async (): Promise<Session> => {
    const context = await site.browser.newContext({ viewport: { width: 1100, height: 800 } });
    const [name = "", ...rest] = site.cookie.split("=");
    await context.addCookies([{ name, value: rest.join("="), url: site.origin }]);
    const page = await context.newPage();
    const errors: Array<string> = [];
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.stack ?? error.name}`));
    page.on("console", (message) => {
      if (/EXCEPTION|Uncaught/u.test(message.text())) errors.push(`console: ${message.text()}`);
    });
    return { page, errors, close: () => context.close() };
  });

interface NewOptions {
  readonly title?: string;
  readonly files?: Record<string, string>;
  readonly csv?: string;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

/**
 * Create a typed artifact whose version 1 is the editor's entry page. The API refuses to write
 * `index.html` of a typed artifact, so the entry goes in as a site and the draft is then typed,
 * the way the server's own editor tests seed one.
 */
const newArtifact = (site: SiteWorld, type: EditorType, options: NewOptions = {}) =>
  Effect.gen(function* () {
    const files: Record<string, string> = {
      "index.html": entryFor(type, options.title ?? "Untitled", options.csv),
      ...options.files,
    };
    for (const text of Object.values(files)) {
      const data = bytesOf(text);
      const stored = yield* api(site.server, `/api/blobs/${sha256(data)}`, {
        method: "PUT",
        bytes: data,
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.strictEqual(stored.status, 200);
    }
    const made = yield* api(site.server, "/api/sites", {
      json: {
        files: Object.entries(files).map(([path, text]) => ({
          path,
          sha256: sha256(bytesOf(text)),
        })),
        title: options.title ?? "Untitled",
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

/** Open `/f/<id>` and return the editor frame once `ready` is in place. */
const openEditor = (session: Session, site: SiteWorld, id: string, ready: string) =>
  Effect.promise(async (): Promise<Frame> => {
    await session.page.goto(`${site.origin}/f/${id}`);
    const handle = await session.page.waitForSelector("#pb-frame", { timeout: 20_000 });
    const frame = await handle.contentFrame();
    assert.isNotNull(frame);
    const inner = frame as Frame;
    await inner.waitForSelector(ready, { timeout: 30_000 });
    return inner;
  });

const SAVE_WAIT = 20_000;

/** Poll until `check` returns a value; fail with `what` after `ms`. */
const until = async <A>(
  what: string,
  check: () => Promise<A | undefined | false>,
  ms = SAVE_WAIT,
): Promise<A> => {
  const stop = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    // oxlint-disable-next-line executor/no-try-catch-or-throw, executor/no-error-constructor -- a polling helper at the test boundary: the test fails with this text
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};

/** Click a sheet cell and wait until it is the active one, so the keys that follow go to it. */
const pickCell = async (frame: Frame, name: string) => {
  await until(`${name} to become the active cell`, async () => {
    await frame.click(`table.sheet td[aria-label='${name}']`);
    return (await frame.textContent("#cellref")) === name;
  });
};

/** The kinds the slash menu offers right now. */
const menuKinds = (frame: Frame) =>
  frame
    .locator("#menu button[data-k]")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-k")));

/** The `size-*` classes of the media figure. */
const sizeClasses = (frame: Frame) =>
  frame.$eval("#doc figure.media", (node) =>
    [...node.classList].filter((name) => name.startsWith("size-")),
  );

/** Click a place in the doc and wait until the doc itself holds the focus, so the keys that follow land. */
const focusDoc = async (frame: Frame, selector: string) => {
  await until("the doc to take the focus", async () => {
    await frame.click(selector);
    return frame.evaluate(() => document.activeElement?.id === "doc");
  });
};

/** The text of a file of the artifact's head version, or `undefined` while it is absent. */
const fileOf = (site: SiteWorld, id: string, path: string) =>
  Effect.map(send(site.server, `/api/a/${id}/f/${path}`, { accept: "*/*" }), (res) =>
    res.status === 200 ? res.text : undefined,
  );

/** Write one document of the artifact through the doc API, as an agent does. */
const putDoc = (
  site: SiteWorld,
  id: string,
  path: string,
  data: Record<string, unknown>,
  ifMatch = 0,
) =>
  Effect.gen(function* () {
    const put = yield* send(site.server, `/api/a/${id}/d/${path}`, {
      method: "PUT",
      json: data,
      headers: { "If-Match": String(ifMatch) },
    });
    assert.strictEqual(put.status, 200, `${path}: ${put.text}`);
  });

/** The rows of a sheet as the grid shows them: the text of every cell. */
const gridOf = (frame: Frame) =>
  frame.evaluate(() =>
    [...document.querySelectorAll("table.sheet tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent ?? ""),
    ),
  );

/** The row documents of a sheet, by id, as the doc API lists and reads them. */
const rowDocs = (site: SiteWorld, id: string) =>
  Effect.gen(function* () {
    const listed = yield* api(site.server, `/api/a/${id}/d`);
    const paths = (listed.body["docs"] as ReadonlyArray<{ path: string }>)
      .map((doc) => doc.path)
      .filter((path) => path.startsWith("rows/"));
    const out: Record<string, Record<string, unknown>> = {};
    for (const path of paths) {
      const got = yield* api(site.server, `/api/a/${id}/d/${path}`);
      // A row can go between the listing and the read.
      if (got.status === 200) {
        out[path.slice(5)] = got.body["doc"].data;
      }
    }
    return out;
  });

/** A bare static file server on loopback over an unzipped export; it is closed when `use` ends. */
const offline = <A, E, R>(
  files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
  use: (origin: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(
      () =>
        new Promise<Server>((resolve) => {
          const server = createServer((request, response) => {
            const path = (request.url ?? "/").split("?")[0] ?? "/";
            const name = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
            const file = files.find((entry) => entry.path === name);
            if (file === undefined) {
              response.writeHead(404);
              response.end();
              return;
            }
            response.writeHead(200, {
              "content-type": name.endsWith(".html")
                ? "text/html; charset=utf-8"
                : "application/octet-stream",
            });
            response.end(file.bytes);
          });
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) => use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    (server) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
  );

describe("e2e suite 5: doc and sheet editors", () => {
  it.layer(siteLayer, { timeout: 180_000 })("one server", (it) => {
    it.effect(
      "E46 every type opens empty and ready, and a missing project file is a 404 with CORS",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const session = yield* openSession(site);
          const ready: Record<EditorType, string> = {
            doc: "article#doc[contenteditable]",
            sheet: "table.sheet",
            whiteboard: "#view",
            design: "#app *",
            slides: "#app *",
          };
          for (const type of ["doc", "sheet", "whiteboard", "design", "slides"] as const) {
            const id = yield* newArtifact(site, type);
            const frame = yield* openEditor(session, site, id, ready[type]);
            if (type === "doc" || type === "sheet") {
              yield* Effect.promise(() =>
                frame.waitForFunction(
                  () => /Saved/u.test(document.querySelector("#status")?.textContent ?? ""),
                  undefined,
                  { timeout: 20_000 },
                ),
              );
            }
            // The lease token is the second segment of the frame's path: `/c/<lease>/index.html`.
            const lease = new URL(frame.url()).pathname.split("/")[2] ?? "";
            assert.isAbove(lease.length, 10, type);
            const missing = yield* send(site.server, `/c/${lease}/project/nothing-yet`, {
              site: true,
              token: null,
              accept: "*/*",
            });
            assert.strictEqual(missing.status, 404, type);
            assert.strictEqual(missing.headers["access-control-allow-origin"], "*", type);
          }
          assert.deepEqual(session.errors, []);
          yield* Effect.promise(() => session.close());
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E47 the doc editor from New: shortcuts, slash menu, table, title, tasks and paste",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const session = yield* openSession(site);
          const id = yield* newArtifact(site, "doc");
          const frame = yield* openEditor(session, site, id, "article#doc[contenteditable]");
          const { page } = session;
          const kb = page.keyboard;
          const inDoc = <A>(read: () => A) => Effect.promise(() => frame.evaluate(read));
          const status = () => frame.locator("#status").innerText();

          yield* Effect.promise(() =>
            until("the editor to be saved at v1", async () => /Saved · v1/u.test(await status())),
          );

          const typed = yield* Effect.promise(async () => {
            // The empty document opens on its title: click it and write.
            await focusDoc(frame, "#doc h1");
            await kb.type("Field notes");
            await kb.press("Enter");
            await kb.type("Plain **bold** end and `code` ok");
            await kb.press("Enter");
            await kb.type("## Second");
            await kb.press("Enter");
            await kb.type("[] first task");
            await kb.press("Enter");
            await kb.type("second task");
            await kb.press("Enter");
            await kb.press("Enter");
            await kb.type("> quoted");
            await kb.press("Enter");
            await kb.press("Enter");
            await kb.type("```");
            await kb.press("Enter");
            await kb.type("const a = 1;");
            await kb.press("Enter");
            await kb.press("Enter");
            await kb.type("---");
            await kb.press("Enter");
            await kb.type("# Appendix");
            await kb.press("Enter");
            // The slash menu filters to one block.
            await kb.type("/tab");
            await frame.waitForSelector("#menu button[data-k='table']");
            const items = await menuKinds(frame);
            await kb.press("Enter");
            // A table opens with a header row and two rows; Tab in the last cell adds a fourth.
            const rowsBefore = await frame.locator("#doc table tr").count();
            for (const cell of ["A", "B", "C", "1", "2", "3", "4", "5", "6"]) {
              await kb.type(cell);
              await kb.press("Tab");
            }
            const rowsAfter = await frame.locator("#doc table tr").count();
            return { items, rowsBefore, rowsAfter };
          });
          assert.deepEqual(typed.items, ["table"]);
          assert.strictEqual(typed.rowsBefore, 3);
          assert.strictEqual(typed.rowsAfter, 4);

          // A task box toggles, and the table gains a column.
          yield* Effect.promise(async () => {
            await frame.click("#doc li[data-todo]", { position: { x: 6, y: 10 } });
            await frame.click("#cells button[aria-label='Add column']");
          });
          assert.strictEqual(
            yield* inDoc(() =>
              document.querySelector("#doc li[data-todo]")?.getAttribute("data-todo"),
            ),
            "done",
          );
          assert.strictEqual(
            yield* inDoc(() => document.querySelectorAll("#doc table tr:first-child th").length),
            4,
          );

          // Markdown on the clipboard becomes blocks; foreign HTML is reduced to what a document holds.
          yield* Effect.promise(async () => {
            await frame.click("#doc > p:last-child");
            const paste = (plain: string, markup?: string) =>
              frame.evaluate(
                ([text, html]) => {
                  const data = new DataTransfer();
                  data.setData("text/plain", text ?? "");
                  if (html) data.setData("text/html", html);
                  document.querySelector("#doc")?.dispatchEvent(
                    new ClipboardEvent("paste", {
                      clipboardData: data,
                      bubbles: true,
                      cancelable: true,
                    }),
                  );
                },
                [plain, markup] as const,
              );
            await paste("## Pasted heading\n\n- one\n- two\n\n**strong** text");
            await kb.press("Enter");
            await paste(
              "plain",
              '<p onclick="alert(1)" style="color:red" class="x">Hello <b>bold</b>' +
                "<script>alert(1)</script>" +
                '<img src="x" onerror="alert(1)">' +
                '<a href="javascript:alert(1)">bad</a>' +
                '<span style="font-weight:700">span</span></p>',
            );
          });
          assert.strictEqual(session.errors.length, 0);

          const saved = yield* Effect.promise(() =>
            until("the doc to save", async () => {
              const text = await Effect.runPromise(fileOf(site, id, "project/doc.html"));
              return text?.includes("<b>span</b>") === true ? text : undefined;
            }),
          );
          const table =
            "<table><tbody>" +
            "<tr><th>A</th><th><br></th><th>B</th><th>C</th></tr>" +
            "<tr><td>1</td><td><br></td><td>2</td><td>3</td></tr>" +
            "<tr><td>4</td><td><br></td><td>5</td><td>6</td></tr>" +
            "<tr><td><br></td><td><br></td><td><br></td><td><br></td></tr>" +
            "</tbody></table>";
          assert.strictEqual(
            saved,
            "<h1>Field notes</h1>" +
              "<p>Plain <b>bold</b> end and <code>code</code> ok</p>" +
              "<h2>Second</h2>" +
              '<ul><li data-todo="done">first task</li><li data-todo="">second task</li></ul>' +
              "<blockquote>quoted</blockquote>" +
              "<pre>const a = 1;</pre>" +
              "<hr><h1>Appendix</h1>" +
              table +
              "<h2>Pasted heading</h2><ul><li>one</li><li>two</li></ul>" +
              "<p><b>strong</b> text</p>" +
              "<p>Hello <b>bold</b>bad<b>span</b></p>",
          );
          assert.notMatch(saved, /\u200b|\u200c|\u200d|\ufeff/u);
          assert.notMatch(saved, /style=|<span|<script|onclick|onerror|javascript:|<img|class=/u);

          // The title follows the first heading until a person names it.
          const titled = yield* Effect.promise(() =>
            until("the title to follow the heading", async () => {
              const got = await Effect.runPromise(api(site.server, `/api/a/${id}`));
              return got.body["artifact"].title === "Field notes" ? true : undefined;
            }),
          );
          assert.isTrue(titled);
          const renamed = yield* api(site.server, `/api/a/${id}`, {
            method: "PATCH",
            json: { title: "Chosen name" },
          });
          assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
          yield* Effect.promise(async () => {
            await focusDoc(frame, "#doc h1");
            await kb.press("End");
            await kb.type(" again");
          });
          yield* Effect.promise(() =>
            until("the edited heading to save", async () => {
              const text = await Effect.runPromise(fileOf(site, id, "project/doc.html"));
              return text?.startsWith("<h1>Field notes again</h1>") === true ? true : undefined;
            }),
          );
          const after = yield* api(site.server, `/api/a/${id}`);
          assert.strictEqual(after.body["artifact"].title, "Chosen name");
          assert.match(yield* Effect.promise(status), /Saved · v\d+/u);
          assert.deepEqual(session.errors, []);
          yield* Effect.promise(() => session.close());
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E48 the sheet: rows are docs, formulas compute, a person and an agent fill it together",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const session = yield* openSession(site);
          const id = yield* newArtifact(site, "sheet", { title: "Budget" });
          // The sheet is documents: one `meta/sheet` with the columns, one `rows/<id>` per row.
          yield* putDoc(site, id, "meta/sheet", { cols: ["A", "B", "C", "D"] });
          const seed: ReadonlyArray<Record<string, unknown>> = [
            { pos: 1, a: "Item", b: "Qty", c: "Cost", d: "Line" },
            { pos: 2, a: "Totals", b: "=AVG(D3:D50)", c: "=MAX(D3:D50)", d: "=SUM(D3:D50)" },
            { pos: 3, a: "Hosting", b: 3, c: 120, d: "=B3*C3" },
            { pos: 4, a: "Design", b: 1, c: 250, d: "=B4*C4" },
            { pos: 5, a: "Licenses", b: 4, c: 130.5, d: "=B5*C5" },
          ];
          for (const [index, row] of seed.entries()) {
            yield* putDoc(site, id, `rows/r000${index + 1}`, row);
          }
          const frame = yield* openEditor(session, site, id, "table.sheet td[aria-label='D2']");
          const cell = (name: string) => `table.sheet td[aria-label='${name}']`;
          const shows = (name: string, text: string) =>
            Effect.promise(() =>
              frame.waitForFunction(
                ([selector, want]) => document.querySelector(selector ?? "")?.textContent === want,
                [cell(name), text] as const,
                { timeout: 20_000 },
              ),
            );
          yield* shows("D2", "1132");
          assert.deepEqual(yield* Effect.promise(() => gridOf(frame)), [
            ["Item", "Qty", "Cost", "Line"],
            ["Totals", "377.333333333", "522", "1132"],
            ["Hosting", "3", "120", "360"],
            ["Design", "1", "250", "250"],
            ["Licenses", "4", "130.5", "522"],
          ]);

          // The person sets the cost to 500: the line and the total follow, and the row doc is saved.
          yield* Effect.promise(async () => {
            await pickCell(frame, "C4");
            await session.page.keyboard.type("500");
            await session.page.keyboard.press("Enter");
          });
          yield* shows("D4", "500");
          yield* shows("D2", "1382");
          yield* Effect.promise(() =>
            until("the edited row to save", async () => {
              const rows = await Effect.runPromise(rowDocs(site, id));
              return rows["r0004"]?.["c"] === "500" ? rows : undefined;
            }),
          );

          // An agent adds a row through the doc API: it shows up live, with no reload.
          yield* putDoc(site, id, "rows/r0006", {
            pos: 6,
            a: "Domains",
            b: 1,
            c: 95.5,
            d: "=B6*C6",
          });
          yield* Effect.promise(() =>
            frame.waitForFunction(
              () =>
                document.querySelector("table.sheet td[aria-label='D2']")?.textContent === "1477.5",
              undefined,
              { timeout: 30_000 },
            ),
          );
          const live = yield* Effect.promise(() => gridOf(frame));
          assert.deepEqual(live[1], ["Totals", "369.375", "522", "1477.5"]);
          assert.deepEqual(live[5], ["Domains", "1", "95.5", "95.5"]);

          // Add a row and type a text that starts like a formula, add an empty row and delete it.
          const press = (name: string) => frame.click(`#format button[data-cmd='${name}']`);
          yield* Effect.promise(async () => {
            await press("row+");
            await frame.waitForSelector(cell("A7"));
            await pickCell(frame, "A7");
            await session.page.keyboard.type("+SUM(1,1)");
            await session.page.keyboard.press("Enter");
            await press("row+");
            await frame.waitForSelector(cell("A8"));
            await pickCell(frame, "A8");
            await press("row-");
          });
          yield* Effect.promise(() =>
            until("the extra row to leave", async () => {
              const grid = await gridOf(frame);
              return grid.length === 7 ? grid : undefined;
            }),
          );
          yield* Effect.promise(() =>
            until("the row docs to settle", async () => {
              const rows = await Effect.runPromise(rowDocs(site, id));
              return Object.keys(rows).length === 7 ? rows : undefined;
            }),
          );

          // Add a column, and rename the sheet through the title box.
          yield* Effect.promise(async () => {
            await press("col+");
            await frame.waitForSelector(cell("E1"));
            await frame.fill("input#title", "Q4 budget");
            await frame.press("input#title", "Enter");
            await frame.dispatchEvent("input#title", "change");
          });
          yield* Effect.promise(() =>
            until("the column and the title to save", async () => {
              const meta = await Effect.runPromise(api(site.server, `/api/a/${id}/d/meta/sheet`));
              const got = await Effect.runPromise(api(site.server, `/api/a/${id}`));
              return (meta.body["doc"].data["cols"] as ReadonlyArray<string>).length === 5 &&
                got.body["artifact"].title === "Q4 budget"
                ? true
                : undefined;
            }),
          );

          // The CSV download: the cells as typed, and a text that starts like a formula is guarded.
          const [download] = yield* Effect.promise(() =>
            Promise.all([session.page.waitForEvent("download"), press("export")]),
          );
          assert.strictEqual(download.suggestedFilename(), "sheet.csv");
          const stream = yield* Effect.promise(() => download.createReadStream());
          const csv = yield* Effect.promise(async () => {
            const chunks: Array<Buffer> = [];
            for await (const chunk of stream) chunks.push(Buffer.from(chunk));
            return Buffer.concat(chunks).toString("utf8");
          });
          // Formulas leave as text with the guard mark, since a spreadsheet would run them. The
          // deleted row pulled the open end of each range in by one.
          assert.strictEqual(
            csv,
            [
              "Item,Qty,Cost,Line,",
              "Totals,'=AVG(D3:D49),'=MAX(D3:D49),'=SUM(D3:D49),",
              "Hosting,3,120,'=B3*C3,",
              "Design,1,500,'=B4*C4,",
              "Licenses,4,130.5,'=B5*C5,",
              "Domains,1,95.5,'=B6*C6,",
              '"\'+SUM(1,1)",,,,',
            ].join("\r\n"),
          );
          assert.deepEqual(session.errors, []);
          yield* Effect.promise(() => session.close());
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E56 a doc with an uploaded video and a private YouTube embed survives editing and export",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const session = yield* openSession(site);
          // The player host is stubbed: no test ever reaches the network.
          const framed: Array<string> = [];
          yield* Effect.promise(() =>
            session.page.context().route("https://www.youtube-nocookie.com/**", (route) => {
              framed.push(route.request().url());
              return route.fulfill({
                status: 200,
                contentType: "text/html",
                body: "<!doctype html><title>stub</title><p>stub player</p>",
              });
            }),
          );
          const id = yield* newArtifact(site, "doc", { title: "Media" });
          const frame = yield* openEditor(session, site, id, "article#doc[contenteditable]");
          yield* Effect.promise(() =>
            frame.waitForFunction(
              () => /Saved · v\d+/u.test(document.querySelector("#status")?.textContent ?? ""),
              undefined,
              { timeout: 20_000 },
            ),
          );
          const kb = session.page.keyboard;
          yield* Effect.promise(async () => {
            await focusDoc(frame, "#doc h1");
            await kb.press("End");
            await kb.type(" walkthrough");
          });
          // Let the heading save first: an upload commits a version of its own.
          yield* Effect.promise(() =>
            until("the heading to save", async () => {
              const text = await Effect.runPromise(fileOf(site, id, "project/doc.html"));
              return text?.startsWith("<h1>Media walkthrough</h1>") === true ? true : undefined;
            }),
          );

          // An upload through the file input becomes a file under `project/media/` and a video.
          const clip = "not really an mp4, only bytes";
          yield* Effect.promise(async () => {
            await focusDoc(frame, "#doc p");
            await frame.setInputFiles("input#file", {
              name: "walkthrough.mp4",
              mimeType: "video/mp4",
              buffer: Buffer.from(clip),
            });
            await frame.waitForSelector("#doc figure.media video");
          });
          const video = yield* Effect.promise(() =>
            frame.$eval("#doc figure.media video", (node) => ({
              src: node.getAttribute("src"),
              controls: node.hasAttribute("controls"),
              preload: node.getAttribute("preload"),
              playsinline: node.hasAttribute("playsinline"),
            })),
          );
          assert.deepEqual(video, {
            src: "media/walkthrough.mp4",
            controls: true,
            preload: "metadata",
            playsinline: true,
          });
          const stored = yield* Effect.promise(() =>
            until("the video file", () =>
              Effect.runPromise(fileOf(site, id, "project/media/walkthrough.mp4")),
            ),
          );
          assert.strictEqual(stored, clip);

          // The embed dialog: a bad link is refused with a reason, a YouTube link adds a play button.
          const dialogSays = (url: string) =>
            Effect.promise(async () => {
              await frame.fill("#embed-url", url);
              await frame.click("#embed-add");
              return frame.$eval("#embed-error", (node) => node.textContent);
            });
          yield* Effect.promise(async () => {
            await frame.click("#doc p:last-child");
            await frame.click("#bar button[data-cmd='embed']");
            await frame.waitForSelector("dialog#embed-dialog[open]");
          });
          assert.strictEqual(yield* dialogSays("nope"), "Enter a YouTube or Vimeo URL.");
          assert.strictEqual(
            yield* dialogSays("https://example.com/watch?v=abcdefghijk"),
            "That is not a supported YouTube or Vimeo link.",
          );
          yield* dialogSays("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
          yield* Effect.promise(() => frame.waitForSelector("#doc figure[data-embed='youtube']"));
          const placed = yield* Effect.promise(() =>
            frame.$eval("#doc figure[data-embed='youtube']", (node) => ({
              id: node.getAttribute("data-id"),
              button: node.querySelectorAll("button.embed-button").length,
              frames: node.querySelectorAll("iframe").length,
            })),
          );
          assert.deepEqual(placed, { id: "dQw4w9WgXcQ", button: 1, frames: 0 });

          // Size controls act on the selected picture or video.
          const classes = () => Effect.promise(() => sizeClasses(frame));
          const sized = (label: string) =>
            Effect.promise(async () => {
              await frame.click("#doc figure.media video");
              await frame.click(`#media-tools button[aria-label='${label}']`);
            });
          yield* sized("Small");
          assert.deepEqual(yield* classes(), ["size-small"]);
          yield* sized("Wide");
          // Wide is the full width of the page: it is the figure with no size class.
          assert.deepEqual(yield* classes(), []);
          yield* sized("Medium");
          assert.deepEqual(yield* classes(), ["size-medium"]);

          // The play button loads the player frame, from the privacy-enhanced host, on demand.
          yield* Effect.promise(async () => {
            await frame.click("#doc figure[data-embed] .embed-button");
            await frame.waitForSelector("#doc figure[data-embed] iframe");
          });
          const player = yield* Effect.promise(() =>
            frame.$eval("#doc figure[data-embed] iframe", (node) => node.getAttribute("src")),
          );
          assert.match(
            String(player),
            /^https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?autoplay=1$/u,
          );
          yield* Effect.promise(() =>
            until("the stub player request", async () => framed.length > 0),
          );

          // Saving keeps the play button, never the frame, and drops the selection mark.
          const live = yield* Effect.promise(() =>
            frame.$eval("#doc", (node) => node.querySelectorAll(".media-selected").length),
          );
          assert.isAbove(live, 0, "the loaded embed is selected while it is open");
          yield* Effect.promise(async () => {
            await focusDoc(frame, "#doc h1");
            await kb.press("End");
            await kb.type(" video");
          });
          const saved = yield* Effect.promise(() =>
            until("the media doc to save", async () => {
              const text = await Effect.runPromise(fileOf(site, id, "project/doc.html"));
              return text?.startsWith("<h1>Media walkthrough video</h1>") === true
                ? text
                : undefined;
            }),
          );
          assert.strictEqual(
            saved,
            '<h1>Media walkthrough video</h1><figure class="media size-medium">' +
              '<video src="media/walkthrough.mp4" controls="" preload="metadata" playsinline="">' +
              "</video><figcaption></figcaption></figure>" +
              '<figure class="media-embed size-medium" data-embed="youtube" data-id="dQw4w9WgXcQ">' +
              '<button type="button" class="embed-button"><b>▶</b><small>Play on YouTube<br>' +
              "Loads from YouTube only when you choose.</small></button></figure><p><br></p>",
          );

          // The static export carries the video file and the page.
          const archive = yield* send(site.server, `/f/${id}/archive`, { accept: "*/*" });
          assert.strictEqual(archive.status, 200);
          const zip = Result.getOrThrow(readZip(archive.bytes));
          assert.deepEqual(zip.map((file) => file.path).sort(), [
            "_headers",
            "index.html",
            "project/doc.html",
            "project/media/walkthrough.mp4",
            "reader.html",
          ]);
          const textOf = (path: string) =>
            new TextDecoder().decode(zip.find((file) => file.path === path)?.bytes);
          assert.strictEqual(textOf("project/media/walkthrough.mp4"), clip);
          // Every page of the export gets the site policy first; the writing after it is unchanged.
          assert.match(textOf("project/doc.html"), /^<meta http-equiv="Content-Security-Policy" /u);
          assert.isTrue(textOf("project/doc.html").endsWith(saved));
          assert.notInclude(textOf("project/doc.html"), "<iframe");
          assert.match(
            textOf("index.html"),
            /<meta http-equiv="Content-Security-Policy" content="default-src 'self'; /u,
          );

          // The live page runs under its own policy: no inline script, and only the two video hosts
          // may be framed.
          const lease = new URL(frame.url()).pathname.split("/")[2] ?? "";
          const page = yield* send(site.server, `/c/${lease}/index.html`, {
            site: true,
            token: null,
            accept: "text/html",
          });
          assert.strictEqual(page.status, 200);
          const policy = String(page.headers["content-security-policy"]);
          const directive = (name: string) =>
            policy
              .split("; ")
              .find((part) => part.startsWith(`${name} `))
              ?.slice(name.length + 1);
          assert.isDefined(directive("script-src"));
          assert.notInclude(directive("script-src"), "'unsafe-inline'");
          assert.strictEqual(
            directive("frame-src"),
            "https://www.youtube-nocookie.com https://player.vimeo.com",
          );
          assert.deepEqual(session.errors, []);
          yield* Effect.promise(() => session.close());
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E57 sheet tools: ranges, fill, formula bar, columns, rows, import, checkpoint and export",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const session = yield* openSession(site);
          const id = yield* newArtifact(site, "sheet", { title: "Tools" });
          yield* putDoc(site, id, "meta/sheet", { cols: ["A", "B", "C"] });
          // The first row carries a format this editor does not edit: it must come back as it went,
          // less a colour that is not `#rrggbb`.
          yield* putDoc(site, id, "rows/r0001", {
            pos: 1,
            a: "2",
            b: "5",
            c: "=A1*B1",
            _fmt: { fontWeight: 650, color: "#112233", bg: "red" },
          });
          yield* putDoc(site, id, "rows/r0002", { pos: 2, a: "4", b: "5", c: "" });
          yield* putDoc(site, id, "rows/r0003", { pos: 3, a: "7", b: "", c: "" });
          const frame = yield* openEditor(session, site, id, "table.sheet td[aria-label='C1']");
          const cell = (name: string) => `table.sheet td[aria-label='${name}']`;
          const shows = (name: string, text: string) =>
            Effect.promise(() =>
              frame.waitForFunction(
                ([selector, want]) => document.querySelector(selector ?? "")?.textContent === want,
                [cell(name), text] as const,
                { timeout: 20_000 },
              ),
            );
          const press = (name: string) => frame.click(`#format button[data-cmd='${name}']`);
          const kb = session.page.keyboard;
          yield* shows("C1", "10");

          // A range from C1 to C2 and Fill down: the formula moves with its row.
          yield* Effect.promise(async () => {
            await pickCell(frame, "C1");
            await frame.click(cell("C2"), { modifiers: ["Shift"] });
            await kb.press("Control+d");
          });
          yield* shows("C2", "20");
          yield* Effect.promise(() =>
            until("the filled formula", async () => {
              const rows = await Effect.runPromise(rowDocs(site, id));
              return rows["r0002"]?.["c"] === "=A2*B2" ? true : undefined;
            }),
          );

          // The formula bar names the active cell and sets its text on Enter.
          yield* Effect.promise(async () => {
            await pickCell(frame, "B3");
            assert.strictEqual(await frame.textContent("#cellref"), "B3");
            await frame.fill("#formula input[aria-label='Formula']", "=SUM(A1:A2)");
            await frame.press("#formula input[aria-label='Formula']", "Enter");
          });
          yield* shows("B3", "6");

          // Typing a new quantity recomputes the row, and the row keeps its format.
          yield* Effect.promise(async () => {
            await pickCell(frame, "A1");
            await kb.type("3");
            await kb.press("Enter");
          });
          yield* shows("C1", "15");
          yield* shows("B3", "7");
          const first = yield* Effect.promise(() =>
            until("the edited first row", async () => {
              const row = (await Effect.runPromise(rowDocs(site, id)))["r0001"];
              return row?.["a"] === "3" ? row : undefined;
            }),
          );
          assert.deepEqual(first, {
            pos: 1,
            a: "3",
            b: "5",
            c: "=A1*B1",
            _fmt: { fontWeight: 650, color: "#112233" },
          });

          // Delete the second row: the formula below follows it, and its document goes.
          yield* Effect.promise(async () => {
            await pickCell(frame, "A2");
            await press("row-");
          });
          yield* Effect.promise(() =>
            until("the second row to go", async () => {
              const rows = await Effect.runPromise(rowDocs(site, id));
              return Object.keys(rows).length === 2 ? rows : undefined;
            }),
          );
          assert.deepEqual(yield* Effect.promise(() => gridOf(frame)), [
            ["3", "5", "15"],
            ["7", "3", ""],
          ]);
          yield* Effect.promise(() =>
            until("the shifted formula to save", async () => {
              const rows = await Effect.runPromise(rowDocs(site, id));
              return rows["r0003"]?.["b"] === "=SUM(A1:A1)" ? true : undefined;
            }),
          );
          assert.deepEqual(yield* rowDocs(site, id), {
            r0001: {
              pos: 1,
              a: "3",
              b: "5",
              c: "=A1*B1",
              _fmt: { fontWeight: 650, color: "#112233" },
            },
            // `=SUM(A1:A2)` lost the deleted row and became `=SUM(A1:A1)`.
            r0003: { pos: 3, a: "7", b: "=SUM(A1:A1)", c: "" },
          });

          // A column is added at the end and the active one is deleted.
          yield* Effect.promise(async () => {
            await press("col+");
            await frame.waitForSelector(cell("D1"));
            await pickCell(frame, "D1");
            await press("col-");
          });
          yield* Effect.promise(() =>
            until("the column to come and go", async () => {
              const meta = await Effect.runPromise(api(site.server, `/api/a/${id}/d/meta/sheet`));
              return (meta.body["doc"].data["cols"] as ReadonlyArray<string>).length === 3
                ? true
                : undefined;
            }),
          );

          // Import a CSV: it replaces the sheet, and its header row has a Ticket column.
          yield* Effect.promise(async () => {
            await frame.setInputFiles("input[type='file'][accept='.csv,text/csv']", {
              name: "tickets.csv",
              mimeType: "text/csv",
              buffer: Buffer.from("Item,Ticket\r\nWidget,12.5\r\n"),
            });
            await frame.waitForSelector(cell("B2"));
          });
          yield* shows("B1", "Ticket");
          yield* shows("B2", "12.5");
          yield* Effect.promise(() =>
            until("the imported rows to save", async () => {
              const rows = await Effect.runPromise(rowDocs(site, id));
              const metas = await Effect.runPromise(api(site.server, `/api/a/${id}/d/meta/sheet`));
              const dumped = JSON.stringify(rows);
              return Object.keys(rows).length === 2 &&
                (metas.body["doc"].data["cols"] as ReadonlyArray<string>).length === 2 &&
                dumped.includes("Ticket") &&
                dumped.includes("12.5")
                ? true
                : undefined;
            }),
          );

          // A checkpoint writes `project/sheet.csv`, and the site export carries it.
          yield* Effect.promise(async () => {
            await press("checkpoint");
            await frame.waitForFunction(
              () =>
                /Checkpoint saved\./u.test(document.querySelector("#status")?.textContent ?? ""),
              undefined,
              { timeout: 20_000 },
            );
          });
          const archive = yield* send(site.server, `/f/${id}/archive`, { accept: "*/*" });
          assert.strictEqual(archive.status, 200);
          const zip = Result.getOrThrow(readZip(archive.bytes));
          // The typed bundle is not part of the export: the page, the checkpoint CSV, the reader and the headers are.
          assert.deepEqual(zip.map((file) => file.path).sort(), [
            "_headers",
            "index.html",
            "project/sheet.csv",
            "reader.html",
          ]);
          const textOf = (path: string) =>
            new TextDecoder().decode(zip.find((file) => file.path === path)?.bytes);
          assert.include(textOf("project/sheet.csv"), "Ticket");
          assert.include(textOf("project/sheet.csv"), "12.5");
          assert.match(
            textOf("index.html"),
            /^<!doctype html>\n<html lang="en">\n<head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; /u,
          );
          for (const path of ["index.html", "reader.html"]) {
            assert.notInclude(textOf(path), "Open this sheet in Pressbed");
          }

          // A plain static server with no Pressbed behind it: the reader shows the sheet.
          const shown = yield* offline(zip, (origin) =>
            Effect.promise(async () => {
              await session.page.goto(`${origin}/reader.html`);
              await session.page.waitForSelector("#canvi-static pre", { state: "attached" });
              await session.page.click("#canvi-static summary");
              return {
                title: await session.page.textContent("#canvi-static h1"),
                texts: await session.page.locator("#canvi-static pre").allTextContents(),
              };
            }),
          );
          assert.strictEqual(shown.title, "Tools");
          assert.deepEqual([...shown.texts].sort(), [
            '{"cols":["A","B"]}',
            '{"pos":1,"a":"Item","b":"Ticket"}',
            '{"pos":2,"a":"Widget","b":"12.5"}',
          ]);
          assert.deepEqual(session.errors, []);
          yield* Effect.promise(() => session.close());
        }),
      { timeout: 90_000 },
    );
  });
});
