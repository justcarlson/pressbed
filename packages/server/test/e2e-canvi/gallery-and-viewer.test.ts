/// <reference lib="dom" />
/* oxlint-disable typescript/no-explicit-any -- the tests read many JSON shapes */
/**
 * Suite 4 of the W12B end-to-end tests: folders and archive, search and paging, role-scoped
 * metadata, the phone viewer bar, the external link bar, the gallery, the export equivalence and
 * the artifacts-v1 audit. The API tests share one real server. The browser tests run a real
 * Chromium against a scoped server of their own, so the gallery holds only what a test put there.
 * Every account is `@example.test` and every address is loopback.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { readZip } from "@pressbed/export-static/zip";
import {
  findChromium as auditFindChromium,
  runGalleryAudit,
  THEMES,
  VIEWPORTS,
} from "../../../evals-ui/src/artifacts-v1/audit.ts";
import { startGalleryAuditServer } from "../../../evals-ui/src/artifacts-v1/server.ts";
import { api, csrfOf, send, startServer, TOKEN } from "../support/blackbox.ts";
import type { Running } from "../support/blackbox.ts";
import {
  createArtifactViaApi,
  e2eApi,
  e2eSend,
  findChromium,
  grantRole,
  launchBrowser,
  runPressbedCli,
  World,
  worldLayer,
  writeDocViaApi,
} from "./support/harness.ts";
import type { E2eWorld } from "./support/harness.ts";

/** One value per run, so the names of a test never meet the names of another. */
const RUN = Date.now().toString(36);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const WAIT = { timeout: 20_000 } as const;

// --- Servers and sessions -------------------------------------------------------------------

interface Owned {
  readonly server: Running;
  readonly origin: string;
  /** `pressbed_session=...` of the owner. */
  readonly cookie: string;
}

/** A scoped server and the session of its owner, signed in with the bootstrap token. */
const ownedServer = (args: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const server = yield* startServer({ args });
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const signed = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: new URLSearchParams({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: TOKEN,
      }).toString(),
      headers: { ...FORM, Cookie: (page.headers["set-cookie"] ?? "").split(";")[0] ?? "" },
    });
    assert.strictEqual(signed.status, 303, signed.text);
    const cookie = /pressbed_session=[^;,\s]+/u.exec(signed.headers["set-cookie"] ?? "")?.[0] ?? "";
    assert.isAbove(cookie.length, 20);
    return { server, origin: `http://127.0.0.1:${server.port}`, cookie } satisfies Owned;
  });

/** A signed-in tab of the owner, closed with the scope. */
const ownerTab = (
  browser: Browser,
  owned: Owned,
  width: number,
  height: number,
  options: { readonly touch?: boolean } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const context = await browser.newContext({
        viewport: { width, height },
        hasTouch: options.touch ?? false,
      });
      const [name = "", ...rest] = owned.cookie.split("=");
      await context.addCookies([{ name, value: rest.join("="), url: owned.origin }]);
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      return { context, page };
    }),
    (tab) => Effect.promise(() => tab.context.close()),
  );

// --- Artifacts over the API ------------------------------------------------------------------

const PAGE_HTML = (title: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>` +
  `<style>body{font:16px sans-serif;margin:0;padding:24px}</style></head>` +
  `<body><h1 id="hero">${title}</h1><p>A page for the viewer.</p></body></html>`;

/** One page artifact with a published `index.html`, made as the owner of a scoped server. */
const publishPage = (owned: Owned, title: string) =>
  Effect.gen(function* () {
    const made = yield* api(owned.server, "/api/a", { json: { title, type: "page" } });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    const id = String(made.body["artifact"].id);
    const done = yield* api(owned.server, `/api/a/${id}/v`, {
      json: { base: 0, files: { "index.html": PAGE_HTML(title) } },
    });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    return id;
  });

interface Seed {
  readonly title: string;
  readonly type?: string;
  readonly folder?: string;
}

const seed = (owned: Owned, items: ReadonlyArray<Seed>) =>
  Effect.gen(function* () {
    const ids: Array<string> = [];
    for (const item of items) {
      const made = yield* api(owned.server, "/api/a", {
        json: {
          title: item.title,
          ...(item.type === undefined ? {} : { type: item.type }),
          ...(item.folder === undefined ? {} : { folder: item.folder }),
        },
      });
      assert.strictEqual(made.status, 200, JSON.stringify(made.body));
      ids.push(String(made.body["artifact"].id));
    }
    return ids;
  });

/** The `draftId`s of one page of the drafts list, in order. */
const draftsOf = (world: E2eWorld, query: string, who: Parameters<typeof e2eApi>[1] = "owner") =>
  Effect.gen(function* () {
    const res = yield* e2eApi(world, who, `/api/drafts?${query}`);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return {
      ids: (res.body["drafts"] as Array<any>).map((row) => String(row.draftId)),
      body: res.body as any,
    };
  });

/** The ids of `/api/a` for a query. */
const listOf = (world: E2eWorld, query: string) =>
  Effect.gen(function* () {
    const res = yield* e2eApi(world, "owner", `/api/a${query}`);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body["artifacts"] as Array<any>).map((row) => String(row.id));
  });

const commit = (world: E2eWorld, ref: string, body: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const versions = yield* e2eApi(world, "owner", `/api/a/${ref}/v`);
    const head = versions.body["head"];
    const done = yield* e2eApi(world, "owner", `/api/a/${ref}/v`, {
      json: typeof head === "number" && head > 0 ? { base: head, ...body } : body,
    });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    return done.body["version"] as any;
  });

/** The files of an archive by path. */
const unzip = (bytes: Uint8Array): Record<string, string> => {
  const read = readZip(bytes);
  assert.isTrue(Result.isSuccess(read), "the archive is a ZIP");
  return Result.isSuccess(read)
    ? Object.fromEntries(read.success.map((file) => [file.path, decode(file.bytes)]))
    : {};
};

const archive = (world: E2eWorld, ref: string, query = "") =>
  e2eSend(world, "owner", `/f/${ref}/archive${query}`, { accept: "*/*" });

/** The phone bar as the page lays it out: overflow, labels and the rows of each band. */
const measureBar = () => {
  const shown = (element: Element): boolean => {
    const r = element.getBoundingClientRect();
    const s = getComputedStyle(element);
    return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none";
  };
  const bands = [...document.querySelectorAll(".vband")];
  return {
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    bars: document.querySelectorAll(".vbar").length,
    shownLabels: [...document.querySelectorAll(".vband .vlabel")].filter(shown).length,
    status: document.querySelectorAll(".vstatus").length,
    bands: bands.map((band) => {
      const centres = [...band.querySelectorAll("a, button, input")]
        .filter(shown)
        .map((control) => {
          const r = control.getBoundingClientRect();
          return (r.top + r.bottom) / 2;
        });
      return {
        controls: centres.length,
        spread: centres.length === 0 ? 0 : Math.max(...centres) - Math.min(...centres),
        clipped: band.scrollWidth - band.clientWidth,
      };
    }),
  };
};

// --- The tests -------------------------------------------------------------------------------

describe("e2e suite 4: gallery, folders, search, viewer and export", () => {
  it.layer(worldLayer, { timeout: 180_000 })("one world", (it) => {
    it.effect(
      "E12 files an artifact under a folder name and archives it, for the owner only",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, {
            title: `E12 plan ${RUN}`,
            folder: "  Plans  ",
          });
          const read = (who: Parameters<typeof e2eApi>[1] = "owner") =>
            Effect.map(e2eApi(world, who, `/api/a/${id}`), (res) => res.body["artifact"]);

          // A folder is one trimmed name.
          assert.strictEqual((yield* read()).folder, "Plans");
          assert.deepEqual(yield* listOf(world, `?folder=Plans&q=E12%20plan%20${RUN}`), [id]);
          const moved = yield* e2eApi(world, "owner", `/api/a/${id}`, {
            method: "PATCH",
            json: { folder: "Roadmap" },
          });
          assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
          assert.strictEqual(moved.body["artifact"].folder, "Roadmap");
          assert.deepEqual(yield* listOf(world, `?folder=Plans&q=E12%20plan%20${RUN}`), []);
          assert.deepEqual(yield* listOf(world, `?folder=Roadmap&q=E12%20plan%20${RUN}`), [id]);

          // A folder name is one line of 100 characters at most.
          for (const folder of ["two\nlines", "x".repeat(101)]) {
            const made = yield* e2eApi(world, "owner", "/api/a", {
              json: { title: `E12 bad ${RUN}`, folder },
            });
            assert.strictEqual(made.status, 400, JSON.stringify(made.body));
            assert.include(String(made.body["error"]), "one line of 100 characters");
            const patched = yield* e2eApi(world, "owner", `/api/a/${id}`, {
              method: "PATCH",
              json: { folder },
            });
            assert.strictEqual(patched.status, 400, JSON.stringify(patched.body));
          }
          assert.strictEqual((yield* read()).folder, "Roadmap");

          // Only the owner files or archives. An editor can write, but cannot move.
          yield* grantRole(world, id, "editor", "editor");
          yield* grantRole(world, id, "viewer", "viewer");
          for (const who of ["editor", "viewer"] as const) {
            const denied = yield* e2eApi(world, who, `/api/a/${id}`, {
              method: "PATCH",
              json: { folder: "Hijacked" },
            });
            assert.strictEqual(denied.status, 403, `${who}: ${JSON.stringify(denied.body)}`);
          }
          const editorArchive = yield* e2eApi(world, "editor", `/api/drafts/${id}`, {
            method: "PATCH",
            json: { archived: true },
          });
          assert.include([403, 404], editorArchive.status, JSON.stringify(editorArchive.body));
          assert.strictEqual((yield* read()).folder, "Roadmap");
          assert.include((yield* draftsOf(world, "limit=500")).ids, id);

          // The owner archives: the default list drops it, the archive list holds it.
          const archived = yield* e2eApi(world, "owner", `/api/drafts/${id}`, {
            method: "PATCH",
            json: { archived: true },
          });
          assert.strictEqual(archived.status, 200, JSON.stringify(archived.body));
          assert.notInclude((yield* draftsOf(world, "limit=500")).ids, id);
          assert.include((yield* draftsOf(world, "view=archived&limit=500")).ids, id);
          // The folder survives the archive.
          assert.strictEqual((yield* read()).folder, "Roadmap");
          const restored = yield* e2eApi(world, "owner", `/api/drafts/${id}`, {
            method: "PATCH",
            json: { archived: false },
          });
          assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
          assert.include((yield* draftsOf(world, "limit=500")).ids, id);
          assert.notInclude((yield* draftsOf(world, "view=archived&limit=500")).ids, id);

          // Clearing the folder: null and an empty name both mean none.
          for (const cleared of [null, "   "]) {
            yield* e2eApi(world, "owner", `/api/a/${id}`, {
              method: "PATCH",
              json: { folder: "Again" },
            });
            const res = yield* e2eApi(world, "owner", `/api/a/${id}`, {
              method: "PATCH",
              json: { folder: cleared },
            });
            assert.strictEqual(res.status, 200, JSON.stringify(res.body));
            assert.isNull(res.body["artifact"].folder);
          }

          // The command files the same way.
          const cli = yield* runPressbedCli(world, [
            "artifact",
            "update",
            id,
            "--folder",
            JSON.stringify("From command"),
            "--json",
          ]);
          assert.strictEqual(cli.code, 0, cli.stderr + cli.stdout);
          assert.strictEqual((yield* read()).folder, "From command");
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E13 searches by title and document body, pages the list and filters by folder and archive",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const tag = `needle${RUN}`;
          const body = `bodyword${RUN}`;
          const hidden = `hidden${RUN}`;
          const ids: Array<string> = [];
          for (const [index, folder] of ["Alpha", "Alpha", "Beta", "Beta", "Beta"].entries()) {
            ids.push(yield* createArtifactViaApi(world, { title: `${tag} item ${index}`, folder }));
          }
          const other = yield* createArtifactViaApi(world, { title: `unrelated ${RUN}` });

          // The artifact list matches the record: title and folder.
          assert.sameMembers(yield* listOf(world, `?q=${tag}`), ids);
          assert.sameMembers(yield* listOf(world, `?q=${tag}&folder=Alpha`), ids.slice(0, 2));
          assert.sameMembers(yield* listOf(world, `?q=${tag}&folder=Beta`), ids.slice(2));
          assert.deepEqual(yield* listOf(world, `?q=nomatch${RUN}`), []);

          // The drafts list also finds a word in a shared document, never one in a private doc.
          const put = yield* writeDocViaApi(world, other, "notes/shared", {
            text: `${body} is public`,
          });
          assert.strictEqual(put.status, 200, JSON.stringify(put.body));
          const secret = yield* writeDocViaApi(world, other, `users/local/mine`, {
            text: `${hidden} is private`,
          });
          assert.strictEqual(secret.status, 200, JSON.stringify(secret.body));
          const byTitle = yield* draftsOf(world, `q=${tag}&limit=500`);
          assert.sameMembers(byTitle.ids, ids);
          assert.deepEqual((yield* draftsOf(world, `q=${body}&limit=500`)).ids, [other]);
          assert.deepEqual((yield* draftsOf(world, `q=${hidden}&limit=500`)).ids, []);
          assert.deepEqual(yield* listOf(world, `?q=${hidden}`), []);

          // The drafts list pages: two pages of two, then the last one.
          const seen: Array<string> = [];
          for (const [offset, hasMore] of [
            [0, true],
            [2, true],
            [4, false],
          ] as const) {
            const page = yield* draftsOf(world, `q=${tag}&limit=2&offset=${offset}`);
            assert.strictEqual(page.body.total, 5);
            assert.strictEqual(page.body.limit, 2);
            assert.strictEqual(page.body.offset, offset);
            assert.strictEqual(page.body.hasMore, hasMore);
            assert.isAtMost(page.ids.length, 2);
            seen.push(...page.ids);
          }
          assert.strictEqual(seen.length, 5);
          assert.sameMembers(seen, ids);
          assert.strictEqual(new Set(seen).size, 5, "no row shows on two pages");

          // Archive filter: an archived artifact leaves the default list and its search.
          const gone = ids[0] ?? "";
          const archived = yield* e2eApi(world, "owner", `/api/drafts/${gone}`, {
            method: "PATCH",
            json: { archived: true },
          });
          assert.strictEqual(archived.status, 200, JSON.stringify(archived.body));
          assert.notInclude((yield* draftsOf(world, `q=${tag}&limit=500`)).ids, gone);
          assert.deepEqual((yield* draftsOf(world, `q=${tag}&view=archived&limit=500`)).ids, [
            gone,
          ]);
          assert.strictEqual((yield* draftsOf(world, `q=${tag}&limit=1`)).body.total, 4);
        }),
      { timeout: 60_000 },
    );

    it.effect(
      "E25 scopes metadata by role, never caches it, and answers malformed input with a 400",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E25 scope ${RUN}` });
          yield* grantRole(world, id, "editor", "editor");
          yield* grantRole(world, id, "viewer", "viewer");

          // Every role that can read sees the record with its own role, and no grant list.
          for (const who of ["owner", "editor", "viewer"] as const) {
            const res = yield* e2eApi(world, who, `/api/a/${id}`);
            assert.strictEqual(res.status, 200, who);
            assert.include(res.headers["cache-control"] ?? "", "no-store", who);
            const artifact = res.body["artifact"];
            assert.strictEqual(artifact.id, id);
            assert.strictEqual(artifact.role, who === "owner" ? "owner" : who);
            assert.notProperty(artifact, "grants");
            assert.notProperty(artifact, "subs");
            assert.notInclude(
              JSON.stringify(res.body),
              "@example.test",
              `${who} sees no account name`,
            );
          }
          const stranger = yield* e2eSend(world, "stranger", `/api/a/${id}`);
          assert.strictEqual(stranger.status, 404);
          assert.include(stranger.headers["cache-control"] ?? "", "no-store");

          // Grants are the owner's alone.
          const sharing = yield* e2eApi(world, "owner", `/api/drafts/${id}/sharing`);
          assert.strictEqual(sharing.status, 200, JSON.stringify(sharing.body));
          assert.include(JSON.stringify(sharing.body["grants"]), world.sessions.editor.email);
          assert.include(JSON.stringify(sharing.body["grants"]), world.sessions.viewer.email);
          // An editor may manage sharing, so an editor reads the grants. A viewer and a
          // stranger read nothing of them.
          const editorSharing = yield* e2eApi(world, "editor", `/api/drafts/${id}/sharing`);
          assert.strictEqual(editorSharing.status, 200, JSON.stringify(editorSharing.body));
          assert.include(JSON.stringify(editorSharing.body["grants"]), world.sessions.viewer.email);
          for (const [who, status] of [
            ["viewer", 403],
            ["stranger", 404],
          ] as const) {
            const res = yield* e2eSend(world, who, `/api/drafts/${id}/sharing`);
            assert.strictEqual(res.status, status, who);
            assert.notInclude(res.text, "@example.test", `${who} sees no grant`);
          }

          // The session answer is never cached, and the build is named by the health routes.
          const me = yield* e2eSend(world, "owner", "/api/me");
          assert.strictEqual(me.status, 200);
          assert.include(me.headers["cache-control"] ?? "", "no-store");
          const health = (yield* e2eApi(world, "anon", "/healthz")).body;
          const ready = (yield* e2eApi(world, "anon", "/readyz")).body;
          assert.match(String(health.build), /^[0-9a-z]{6,}$/u);
          assert.strictEqual(ready.build, health.build);

          // A body that is not JSON is a 400 that names the rule, never a 500.
          const bad = yield* e2eSend(world, "owner", "/api/a", {
            method: "POST",
            body: "{nope",
            headers: { "Content-Type": "application/json" },
          });
          assert.strictEqual(bad.status, 400, bad.text);
          assert.include(bad.text, "valid UTF-8 JSON");
          const badPatch = yield* e2eSend(world, "owner", `/api/a/${id}`, {
            method: "PATCH",
            body: "[1,",
            headers: { "Content-Type": "application/json" },
          });
          assert.strictEqual(badPatch.status, 400, badPatch.text);

          // The site listener serves the `/_/` runtime with an ETag and a 304, and a missing
          // asset is a 404. The shared world has no site listener, so a scoped server runs it.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const owned = yield* ownedServer(SITE_ARGS);
              const site = (path: string, headers: Record<string, string> = {}) =>
                send(owned.server, path, { site: true, token: null, headers });
              const first = yield* site("/_/rt.js");
              assert.strictEqual(first.status, 200);
              const etag = first.headers["etag"] ?? "";
              assert.match(etag, /^"[0-9a-f]{8,}"$/u);
              assert.include(first.headers["content-type"] ?? "", "javascript");
              const again = yield* site("/_/rt.js", { "If-None-Match": etag });
              assert.strictEqual(again.status, 304);
              assert.strictEqual(again.text, "");
              const stale = yield* site("/_/rt.js", { "If-None-Match": '"stale"' });
              assert.strictEqual(stale.status, 200);
              for (const path of ["/_/nope.js", "/_/", "/_/lib/rt.js"]) {
                const res = yield* site(path);
                assert.strictEqual(res.status, 404, path);
              }
            }),
          );
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E60 exports the same files as a ZIP and a postplan page over HTTP and the command",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E60 source ${RUN}` });
          yield* commit(world, id, {
            files: { "index.html": "<h1>E60 first</h1>", "assets/a.txt": "alpha one" },
          });
          yield* commit(world, id, {
            files: {
              "index.html": `<!doctype html><title>E60</title><h1 id="t">E60 second ${RUN}</h1>`,
              "assets/a.txt": "alpha two",
              "assets/b.txt": "beta two",
            },
          });
          yield* writeDocViaApi(world, id, "notes/shared", { text: "E60-PUBLIC-DOC" });
          yield* writeDocViaApi(world, id, "users/local/mine", { text: "E60-PRIVATE-USER" });

          // The ZIP holds the head, nothing private, nothing of the server.
          const zip = yield* archive(world, id);
          assert.strictEqual(zip.status, 200);
          assert.include(zip.headers["content-type"] ?? "", "application/zip");
          const files = unzip(zip.bytes);
          assert.strictEqual(files["assets/a.txt"], "alpha two");
          assert.strictEqual(files["assets/b.txt"], "beta two");
          assert.include(files["index.html"] ?? "", `E60 second ${RUN}`);
          for (const path of Object.keys(files)) {
            assert.notMatch(path, /^(?:_comments|_chats|_snapshot|users)\//u, path);
          }
          const all = Object.values(files).join("\n");
          assert.notInclude(all, "E60-PRIVATE-USER");
          for (const secret of [TOKEN, world.keys.rw, world.keys.ro, world.keys.node]) {
            assert.notInclude(all, secret);
          }

          // The command writes the same entries, byte for byte.
          const zipOut = join(world.work, `e60-${RUN}.zip`);
          const cliZip = yield* runPressbedCli(world, [
            "artifact",
            "export",
            id,
            "--target",
            "zip",
            "--out",
            zipOut,
            "--json",
          ]);
          assert.strictEqual(cliZip.code, 0, cliZip.stderr + cliZip.stdout);
          assert.deepEqual(unzip(new Uint8Array(readFileSync(zipOut))), files);

          // A round trip: publish the exported files into a new artifact and export again.
          const copy = yield* createArtifactViaApi(world, { title: `E60 copy ${RUN}` });
          const published = Object.fromEntries(
            Object.entries(files).filter(([path]) =>
              ["index.html", "assets/a.txt", "assets/b.txt"].includes(path),
            ),
          );
          yield* commit(world, copy, { files: published });
          const again = unzip((yield* archive(world, copy)).bytes);
          for (const [path, text] of Object.entries(published)) {
            assert.strictEqual(again[path], text, path);
          }

          // The postplan page carries the head, nothing private, and the command writes it too.
          const page = yield* archive(world, id, "?target=postplan");
          assert.strictEqual(page.status, 200);
          assert.include(page.headers["content-type"] ?? "", "text/html");
          assert.include(page.text, `E60 second ${RUN}`);
          assert.notInclude(page.text, "E60 first");
          assert.notInclude(page.text, "E60-PRIVATE-USER");
          const pageOut = join(world.work, `e60-${RUN}.html`);
          const cliPage = yield* runPressbedCli(world, [
            "artifact",
            "export",
            id,
            "--target",
            "postplan",
            "--out",
            pageOut,
            "--json",
          ]);
          assert.strictEqual(cliPage.code, 0, cliPage.stderr + cliPage.stdout);
          assert.strictEqual(readFileSync(pageOut, "utf8"), page.text);

          // A stranger gets neither.
          for (const query of ["", "?target=postplan"]) {
            assert.strictEqual(
              (yield* e2eSend(world, "stranger", `/f/${id}/archive${query}`, {
                accept: "*/*",
              })).status,
              404,
            );
          }
        }),
      { timeout: 90_000 },
    );
  });

  // --- Browser tests: one scoped server each --------------------------------------------------

  it.effect(
    "E50 keeps the phone viewer bar on one row at 390x664 and 390x844",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const owned = yield* ownedServer(SITE_ARGS);
          const id = yield* publishPage(owned, `E50 phone ${RUN}`);
          const browser = yield* launchBrowser;
          for (const height of [664, 844]) {
            const tab = yield* ownerTab(browser, owned, 390, height, { touch: true });
            const page = tab.page;
            yield* Effect.promise(async () => {
              await page.goto(`${owned.origin}/f/${id}`, { waitUntil: "domcontentloaded" });
              await page.waitForSelector("html.js-ready", WAIT);
              await page.waitForSelector("#pb-frame", WAIT);
              await page.waitForSelector(".vbar", WAIT);
            });
            const bar = yield* Effect.promise(() => page.evaluate(measureBar));
            const at = `390x${height}`;
            assert.strictEqual(bar.bars, 1, at);
            assert.isAtMost(bar.overflow, 0, `${at}: the page scrolls sideways`);
            assert.strictEqual(bar.shownLabels, 0, `${at}: the bar shows icons only`);
            assert.strictEqual(bar.status, 0, `${at}: no .vstatus`);
            assert.isAbove(bar.bands.length, 0, at);
            for (const band of bar.bands) {
              assert.isAbove(band.controls, 0, at);
              assert.isAtMost(band.spread, 6, `${at}: a band holds more than one row`);
              assert.isAtMost(band.clipped, 0, `${at}: a band is clipped`);
            }

            // The comments toggle opens the inspector.
            yield* Effect.promise(async () => {
              assert.strictEqual(await page.locator(".pb-inspector").isVisible(), false, at);
              await page.locator('.vbar button[aria-label^="Comments"]').first().click();
              await page.locator(".pb-inspector").waitFor({ state: "visible", ...WAIT });
            });
            const after = yield* Effect.promise(() =>
              page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
            );
            assert.isAtMost(after, 0, `${at}: the inspector pushes the page sideways`);
          }
        }),
      ),
    { timeout: 90_000 },
  );

  it.effect(
    "E51 offers an external link of the sandboxed frame in the viewer link bar",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const owned = yield* ownedServer(SITE_ARGS);
          const id = yield* publishPage(owned, `E51 link ${RUN}`);
          const browser = yield* launchBrowser;
          const tab = yield* ownerTab(browser, owned, 1280, 800);
          const page = tab.page;
          const frameUrl = yield* Effect.promise(async () => {
            await page.goto(`${owned.origin}/f/${id}`, { waitUntil: "domcontentloaded" });
            await page.waitForSelector("html.js-ready", WAIT);
            const handle = await page.waitForSelector("#pb-frame", WAIT);
            const frame = await handle.contentFrame();
            assert.isNotNull(frame);
            await frame!.waitForLoadState("load", WAIT);
            assert.strictEqual(await page.locator(".linkbar").count(), 0);

            const open = (url: string) =>
              frame!.evaluate<{ ok: boolean; error?: string }>(
                `window.pressbed.use("link").open(${JSON.stringify(url)}).then(
                  () => ({ ok: true }),
                  (error) => ({ ok: false, error: String(error && error.message) }),
                )`,
              );
            // A script link is refused and offers nothing.
            const refused = await open("javascript:alert(1)");
            assert.strictEqual(refused.ok, false);
            assert.match(String(refused.error), /bad link/iu);
            assert.strictEqual(await page.locator(".linkbar").count(), 0);

            // An https link is offered in the bar, to open in a new tab.
            const ok = await open("https://example.com/some/path");
            assert.strictEqual(ok.ok, true);
            const link = page.locator(".linkbar a").first();
            await link.waitFor(WAIT);
            assert.strictEqual(await link.getAttribute("href"), "https://example.com/some/path");
            assert.strictEqual(await link.getAttribute("target"), "_blank");
            assert.strictEqual(await link.getAttribute("rel"), "noopener noreferrer");
            assert.strictEqual(page.url().includes("example.com"), false);
            return frame!.url();
          });
          // The frame never left its own address.
          assert.match(frameUrl, /\/c\/[^/]+\//u);
          assert.notInclude(frameUrl, "example.com");
        }),
      ),
    { timeout: 90_000 },
  );

  it.effect(
    "E52 shows the gallery sidebar, layout toggle, filters and New artifact dialog in a monochrome skin",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const owned = yield* ownedServer();
          yield* seed(owned, [
            { title: `E52 doc one ${RUN}`, type: "doc", folder: "Plans" },
            { title: `E52 doc two ${RUN}`, type: "doc", folder: "Plans" },
            { title: `E52 sheet ${RUN}`, type: "sheet", folder: "Plans" },
            { title: `E52 design ${RUN}`, type: "design", folder: "Design" },
            { title: `E52 slides ${RUN}`, type: "slides" },
            { title: `E52 page ${RUN}`, type: "page" },
          ]);
          const browser = yield* launchBrowser;
          const tab = yield* ownerTab(browser, owned, 1280, 800);
          const page = tab.page;
          const cards = page.locator("ul.pb-g-results li.pb-g-card");
          yield* Effect.promise(async () => {
            await page.goto(`${owned.origin}/artifacts`, { waitUntil: "load" });
            await page.locator(".pb-g-shell").waitFor(WAIT);
            await cards.first().waitFor(WAIT);

            // Sidebar: the library lists every folder.
            const side = page.locator(".pb-g-side");
            assert.isTrue(await side.isVisible());
            for (const name of ["Plans", "Design"]) {
              assert.isAbove(await side.getByText(name, { exact: true }).count(), 0, name);
            }
            assert.strictEqual(await cards.count(), 6);

            // No stray status strip and no fake source file names.
            assert.strictEqual(await page.locator(".vstatus").count(), 0);
            assert.notMatch(await page.locator("body").innerText(), /\.tsx\b/u);

            // Layout toggle.
            const grid = page.locator('[aria-label="Grid view"]');
            const list = page.locator('[aria-label="List view"]');
            const results = page.locator("ul.pb-g-results");
            const shape = () =>
              results.evaluate(
                (element) => `${element.className}|${getComputedStyle(element).display}`,
              );
            const before = await shape();
            await list.click();
            assert.strictEqual(await list.getAttribute("aria-pressed"), "true");
            assert.strictEqual(await grid.getAttribute("aria-pressed"), "false");
            assert.notStrictEqual(await shape(), before, "the list view changes the layout");
            await grid.click();
            assert.strictEqual(await grid.getAttribute("aria-pressed"), "true");
            assert.strictEqual(await shape(), before);

            // Type filter.
            await page.locator(".pb-g-tabs button.pb-g-tab", { hasText: /^doc/iu }).first().click();
            await page.waitForFunction(
              () => document.querySelectorAll("ul.pb-g-results li.pb-g-card").length === 2,
              undefined,
              WAIT,
            );
            await page.locator(".pb-g-tabs button.pb-g-tab", { hasText: /^all/iu }).first().click();
            await page.waitForFunction(
              () => document.querySelectorAll("ul.pb-g-results li.pb-g-card").length === 6,
              undefined,
              WAIT,
            );

            // Folder filter.
            await side.getByText("Plans", { exact: true }).first().click();
            await page.waitForFunction(
              () => document.querySelectorAll("ul.pb-g-results li.pb-g-card").length === 3,
              undefined,
              WAIT,
            );
            assert.include(await page.locator(".pb-g-title").first().innerText(), "Plans");

            // Monochrome skin: no hue in the surfaces, the text or the controls.
            const hues = await page.evaluate(() => {
              const parse = (value: string): Array<number> | null => {
                const match = /rgba?\(([^)]+)\)/u.exec(value);
                if (match === null) return null;
                const parts = (match[1] ?? "").split(/[ ,/]+/u).filter((part) => part !== "");
                if (parts.length > 3 && Number(parts[3]) === 0) return null;
                return parts.slice(0, 3).map(Number);
              };
              const out: Array<string> = [];
              for (const selector of [
                "body",
                ".pb-g-shell",
                ".pb-g-side",
                ".pb-g-title",
                ".pb-g-name",
                ".pb-g-new",
                ".pb-g-tabs button.pb-g-tab",
                ".pb-g-card",
              ]) {
                const element = document.querySelector(selector);
                if (element === null) continue;
                const style = getComputedStyle(element);
                for (const property of ["color", "backgroundColor", "borderTopColor"] as const) {
                  const channels = parse(style[property]);
                  if (channels === null) continue;
                  const spread = Math.max(...channels) - Math.min(...channels);
                  if (spread > 24) out.push(`${selector} ${property} ${style[property]}`);
                }
              }
              return out;
            });
            assert.deepEqual(hues, []);

            // New artifact dialog.
            await page.locator(".pb-g-new").first().click();
            const dialog = page.locator("[role=dialog]");
            await dialog.waitFor({ state: "visible", ...WAIT });
            await dialog.getByRole("button", { name: /cancel/iu }).click();
            await dialog.waitFor({ state: "hidden", ...WAIT });
            await page.locator(".pb-g-new").first().click();
            await dialog.waitFor({ state: "visible", ...WAIT });
            await dialog.locator("input").first().fill(`E52 made here ${RUN}`);
            await dialog.getByRole("button", { name: /^create/iu }).click();
          });
          // The dialog made a real artifact.
          for (let tries = 0; tries < 40; tries += 1) {
            const found = yield* api(owned.server, `/api/a?q=E52%20made%20here%20${RUN}`);
            if ((found.body["artifacts"] as Array<unknown>).length === 1) return;
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 250)));
          }
          assert.fail("the New artifact dialog made no artifact");
        }),
      ),
    { timeout: 90_000 },
  );

  it.effect(
    "E53 pages, searches, files and archives in the gallery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const owned = yield* ownedServer();
          const titles = Array.from(
            { length: 14 },
            (_, index) => `E53 item ${String(index + 1).padStart(2, "0")} ${RUN}`,
          );
          const ids = yield* seed(
            owned,
            titles.map((title) => ({ title, type: "doc" })),
          );
          const browser = yield* launchBrowser;
          const tab = yield* ownerTab(browser, owned, 1280, 900);
          const page = tab.page;
          const count = (page: Page, expected: number) =>
            page.waitForFunction(
              (n) => document.querySelectorAll("ul.pb-g-results li.pb-g-card").length === n,
              expected,
              WAIT,
            );
          yield* Effect.promise(async () => {
            await page.goto(`${owned.origin}/artifacts`, { waitUntil: "load" });
            await page.locator("ul.pb-g-results li.pb-g-card").first().waitFor(WAIT);

            // "Recent" keeps the newest twelve and no more. "All artifacts" pages: twelve, then
            // "Show more" brings the rest.
            await count(page, 12);
            assert.strictEqual(await page.locator(".pb-g-more-row").count(), 0);
            await page
              .locator(".pb-g-side")
              .getByText("All artifacts", { exact: true })
              .first()
              .click();
            await count(page, 12);
            const more = page.locator(".pb-g-more-row button");
            assert.match(await more.innerText(), /2/u);
            await more.click();
            await count(page, 14);
            assert.strictEqual(await page.locator(".pb-g-more-row button").count(), 0);

            // `/` jumps to the search box, and typing narrows the list.
            await page.locator("body").click({ position: { x: 5, y: 5 } });
            await page.keyboard.press("/");
            await page.waitForFunction(
              () => document.activeElement?.id === "pb-g-search",
              undefined,
              WAIT,
            );
            await page.keyboard.type("item 03");
            await count(page, 1);
            assert.include(await page.locator(".pb-g-name").first().innerText(), "E53 item 03");
            await page.locator("#pb-g-search").fill("");
            await count(page, 12);
            await page.locator("#pb-g-search").fill(`E53 item 07 ${RUN}`);
            await count(page, 1);

            // File the one card into a new folder: the sidebar learns the folder.
            const card = page.locator("ul.pb-g-results li.pb-g-card").first();
            await card.hover();
            await card.locator('[aria-label="File in folder"]').click();
            const dialog = page.locator("[role=dialog]");
            await dialog.waitFor({ state: "visible", ...WAIT });
            await dialog.locator("input").first().fill("Filed away");
            await dialog.getByRole("button", { name: /^save/iu }).click();
            await dialog.waitFor({ state: "hidden", ...WAIT });
            await page
              .locator(".pb-g-side")
              .getByText("Filed away", { exact: true })
              .first()
              .waitFor(WAIT);

            // Archive it: it leaves the list.
            await card.hover();
            await card.locator('[aria-label="Archive"]').click();
            await count(page, 0);
          });
          const seventh = ids[6] ?? "";
          const archived = yield* api(owned.server, `/api/a/${seventh}`);
          assert.strictEqual(archived.body["artifact"].folder, "Archive");

          // The Archive view lists it, and Restore puts it back.
          yield* Effect.promise(async () => {
            await page.locator("#pb-g-search").fill("");
            await page.locator(".pb-g-side").getByText("Archive", { exact: true }).first().click();
            await count(page, 1);
            const card = page.locator("ul.pb-g-results li.pb-g-card").first();
            assert.include(await card.innerText(), "E53 item 07");
            await card.hover();
            await card.locator('[aria-label="Restore"]').click();
            await count(page, 0);
          });
          const restored = yield* api(owned.server, `/api/a/${seventh}`);
          assert.isNull(restored.body["artifact"].folder);
        }),
      ),
    { timeout: 90_000 },
  );

  it.effect(
    "PROOF-ARTIFACTS-V1 audits nine viewports in light and dark with no hard defect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // The audit finds its browser through `PRESSBED_CHROMIUM`; point it at the one the suite found.
          const chromium = yield* findChromium;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const before = process.env["PRESSBED_CHROMIUM"];
              process.env["PRESSBED_CHROMIUM"] = chromium;
              return before;
            }),
            (before) =>
              Effect.sync(() => {
                if (before === undefined) delete process.env["PRESSBED_CHROMIUM"];
                else process.env["PRESSBED_CHROMIUM"] = before;
              }),
          );
          assert.strictEqual(auditFindChromium(), chromium);
          const server = yield* startGalleryAuditServer();
          const outDir = yield* Effect.acquireRelease(
            Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-artifacts-v1-proof-"))),
            (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
          );
          const cells = yield* runGalleryAudit({ server, outDir, filter: undefined });

          assert.strictEqual(VIEWPORTS.length, 9);
          assert.strictEqual(THEMES.length, 2);
          assert.strictEqual(cells.length, 18, "nine viewports, light and dark");
          const seen = new Set(cells.map((cell) => `${cell.viewport}-${cell.theme}`));
          assert.strictEqual(seen.size, 18);
          const hard = cells.flatMap((cell) =>
            cell.defects.map(
              (defect) => `${cell.viewport}-${cell.theme} ${defect.kind}: ${defect.detail}`,
            ),
          );
          assert.deepEqual(hard, [], "hardDefects");
          const failedFlows = cells.flatMap((cell) =>
            cell.flows
              .filter((flow) => !flow.ok)
              .map((flow) => `${cell.viewport}-${cell.theme} ${flow.name}: ${flow.detail}`),
          );
          assert.deepEqual(failedFlows, []);
          const sideways = cells.flatMap((cell) =>
            cell.defects
              .filter((defect) => /overflow/iu.test(defect.kind))
              .map((defect) => `${cell.viewport}-${cell.theme}: ${defect.detail}`),
          );
          assert.deepEqual(sideways, [], "no horizontal overflow");
          for (const cell of cells) {
            assert.isAbove(cell.flows.length, 0, `${cell.viewport}-${cell.theme} ran no flow`);
          }
        }),
      ),
    { timeout: 300_000 },
  );
});
