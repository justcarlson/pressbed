/**
 * The high-consequence contract of the server, tested end to end against `main.ts`: a real child
 * process, a real socket, plain HTTP. These cases replaced the Python black-box suites
 * (`test_effect_parity_oracle.py`, `test_postplan_006.py`) that ran against `tailplan_server.py`.
 *
 * Invariants kept here: the upload validator (mXSS, CSS, SVG/MathML, srcset, nesting), the page
 * Content-Security-Policy, API-key and anonymous authority, sharing visibility, slug ownership,
 * multi-page routing, traversal, the direct-port 308, and Tailscale header handling.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { api, firstCookie, send, Server, serverLayer, TOKEN } from "./support/blackbox.ts";
import type { ApiRes, Req, Running } from "./support/blackbox.ts";

const FIXTURES = join(import.meta.dirname, "..", "..", "..", "tests", "fixtures", "effect_parity");
const BYPASSES = join(import.meta.dirname, "fixtures", "contract", "bypasses.json");

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

const Fixture = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Number,
    cases: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        // oxlint-disable-next-line typescript/no-explicit-any -- each fixture has its own shapes
        input: Schema.Record(Schema.String, Schema.Any),
        // oxlint-disable-next-line typescript/no-explicit-any -- each fixture has its own shapes
        expected: Schema.Record(Schema.String, Schema.Any),
      }),
    ),
  }),
);
const decodeFixture = Schema.decodeUnknownSync(Fixture);
const fixture = (name: string) => decodeFixture(readFileSync(join(FIXTURES, name), "utf8"));
const decodeStrings = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const HTML_DOC = `<!doctype html><title>Contract page</title>${VIEWPORT}<p>Body</p>`;

const text = (server: Running, path: string, req: Req = {}) =>
  send(server, path, { accept: "text/html", token: null, ...req });

const upload = (server: Running, payload: Readonly<Record<string, unknown>>, req: Req = {}) =>
  api(server, "/api/uploads", { json: payload, ...req });

const created = (res: ApiRes): ApiRes => {
  assert.isTrue(
    [200, 201].includes(res.status),
    `upload answered ${res.status}: ${JSON.stringify(res.body)}`,
  );
  return res;
};

const csp = (headers: Readonly<Record<string, string>>): string =>
  headers["content-security-policy"] ?? "";

describe("probes, catalogs and uploads", () => {
  it.layer(serverLayer())("plain server", (it) => {
    it.effect("answers /healthz and /readyz without a token", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        for (const path of ["/healthz", "/readyz"]) {
          const res = yield* api(server, path, { token: null });
          assert.strictEqual(res.status, 200, path);
          assert.strictEqual(res.body["ok"], true);
          assert.strictEqual(res.body["service"], "tailplan");
        }
      }),
    );

    it.effect("lists the theme, typography and UI catalogs", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const themes = yield* api(server, "/api/themes", { token: null });
        assert.strictEqual(themes.status, 200);
        assert.strictEqual(themes.body["schemaVersion"], 1);
        assert.isAbove(themes.body["themes"].length, 0);
        const typography = yield* api(server, "/api/typography", { token: null });
        assert.deepStrictEqual(
          // oxlint-disable-next-line typescript/no-explicit-any -- JSON catalog rows
          typography.body["typography"].map((item: any) => item.id).sort(),
          ["all-sans", "serif-sans"],
        );
        const ui = yield* api(server, "/api/ui", { token: null });
        assert.strictEqual(ui.status, 200);
        assert.isAbove(ui.body["items"].length, 0);
      }),
    );

    it.effect("stores an HTML upload and serves every view route", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const result = created(yield* upload(server, { html: HTML_DOC })).body;
        assert.strictEqual(result["versionNumber"], 1);
        assert.strictEqual(result["fileSha256"], sha256(HTML_DOC));
        const draft = result["draftId"];
        const raw = yield* text(server, `/d/${draft}/raw`);
        assert.strictEqual(raw.status, 200);
        assert.strictEqual(raw.text, HTML_DOC);
        assert.include(raw.headers["content-type"] ?? "", "text/html");
        const view = yield* text(server, `/d/${draft}`);
        assert.strictEqual(view.status, 200);
        assert.include(view.text, "<p>Body</p>");
        assert.include(csp(view.headers), "default-src 'none'");
        assert.include(csp(view.headers), "script-src 'none'");
        const version = yield* text(server, `/d/${draft}/v/1`);
        assert.strictEqual(version.status, 200);
        const share = yield* text(server, `/d/${draft}/share`);
        assert.strictEqual(share.status, 200);
        assert.include(share.text, "Contract page");
        const image = yield* send(server, `/d/${draft}/preview.png`, {
          accept: "image/png",
          token: null,
        });
        assert.strictEqual(image.status, 200);
        assert.strictEqual(image.headers["content-type"], "image/png");
        assert.deepStrictEqual(
          Array.from(image.bytes.subarray(0, 8)),
          [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        );
        const view16 = new DataView(
          image.bytes.buffer,
          image.bytes.byteOffset,
          image.bytes.byteLength,
        );
        assert.deepStrictEqual([view16.getUint32(16), view16.getUint32(20)], [1200, 630]);
        assert.strictEqual((yield* text(server, `/d/${draft}/v/9`)).status, 404);
      }),
    );

    it.effect("refuses invalid HTML with issue codes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const res = yield* upload(server, {
          html: "<title>x</title><iframe src=https://x.test></iframe>",
        });
        assert.strictEqual(res.status, 422);
        assert.strictEqual(res.body["ok"], false);
        assert.isTrue(
          res.body["issues"].some(
            (issue: { level: string; code: string }) =>
              issue.level === "error" && issue.code === "blocked-tag",
          ),
        );
      }),
    );

    it.effect("renders Markdown and brief uploads byte for byte", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        for (const testCase of fixture("markdown_brief.json").cases) {
          const spec = testCase.input;
          const payload: Record<string, unknown> = {
            content: spec["content"],
            filename: spec["filename"],
            theme: spec["theme"],
            format: spec["kind"] === "text" ? "text" : "markdown",
            layout: spec["kind"] === "brief" ? "brief" : "reading",
          };
          if (spec["typography"]) {
            payload["typography"] = spec["typography"];
          }
          const res = yield* upload(server, payload);
          if (testCase.expected["error"] !== undefined) {
            assert.strictEqual(res.status, 422, testCase.id);
            assert.strictEqual(res.body["error"], testCase.expected["error"], testCase.id);
            continue;
          }
          assert.strictEqual(res.status, 201, testCase.id);
          assert.strictEqual(res.body["fileSha256"], testCase.expected["htmlSha256"], testCase.id);
          const raw = yield* text(server, `/d/${res.body["draftId"]}/raw`);
          assert.strictEqual(sha256(raw.bytes), testCase.expected["htmlSha256"], testCase.id);
          assert.strictEqual(raw.bytes.length, testCase.expected["htmlBytes"], testCase.id);
        }
      }),
    );

    it.effect("validates the HTML corpus through /api/check", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        for (const testCase of fixture("html_validator.json").cases) {
          if (testCase.input["options"] !== undefined) {
            continue;
          }
          const report = yield* api(server, "/api/check", {
            json: { html: testCase.input["doc"] },
          });
          assert.strictEqual(report.status, 200, testCase.id);
          assert.strictEqual(report.body["ok"], testCase.expected["upload"]["ok"], testCase.id);
          assert.deepStrictEqual(
            // oxlint-disable-next-line typescript/no-explicit-any -- JSON issue rows
            report.body["issues"].map((issue: any) => [issue.level, issue.code]).sort(),
            testCase.expected["upload"]["codes"],
            testCase.id,
          );
        }
      }),
    );

    it.effect("bundles an opted-in Tailplan UI page on upload", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cases = new Map(fixture("ui_bundler.json").cases.map((item) => [item.id, item]));
        const rich = cases.get("bundle.rich-page.standalone");
        assert.isDefined(rich);
        const result = created(yield* upload(server, { html: rich?.input["html"] })).body;
        assert.strictEqual(result["fileSha256"], rich?.expected["htmlSha256"]);
        const raw = yield* text(server, `/d/${result["draftId"]}/raw`);
        assert.strictEqual(raw.text, rich?.expected["html"]);
        const plain = cases.get("bundle.not-opted-in.standalone");
        const plainResult = created(yield* upload(server, { html: plain?.input["html"] })).body;
        assert.strictEqual(plainResult["fileSha256"], sha256(plain?.input["html"]));
      }),
    );

    it.effect("uploads a multi-page folder and serves its pages", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const pages = [
          { path: "index.html", html: HTML_DOC.replace("Body", '<a href="about.html">About</a>') },
          { path: "about.html", html: HTML_DOC.replace("Contract page", "About page") },
        ];
        const result = created(yield* upload(server, { files: pages })).body;
        const draft = result["draftId"];
        assert.deepStrictEqual(
          // oxlint-disable-next-line typescript/no-explicit-any -- JSON page rows
          result["pages"].map((page: any) => page.path).sort(),
          ["about.html", "index.html"],
        );
        const about = yield* text(server, `/d/${draft}/about.html`);
        assert.strictEqual(about.status, 200);
        assert.include(about.text, "<p>Body</p>");
        const index = yield* text(server, `/d/${draft}/`);
        assert.strictEqual(index.status, 200);
        assert.include(index.text, 'href="about.html"');
        assert.strictEqual((yield* text(server, `/d/${draft}/missing.html`)).status, 404);
      }),
    );

    it.effect("replays an idempotent upload and refuses a changed body", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const headers = { "Idempotency-Key": "contract-key-0001" };
        const first = yield* upload(server, { html: HTML_DOC }, { headers });
        assert.strictEqual(first.status, 201);
        const again = yield* upload(server, { html: HTML_DOC }, { headers });
        assert.strictEqual(again.status, 200);
        assert.strictEqual(again.body["draftId"], first.body["draftId"]);
        assert.strictEqual(again.body["versionId"], first.body["versionId"]);
        assert.strictEqual(again.body["replayed"], true);
        const changed = yield* upload(server, { html: `${HTML_DOC}<!-- changed -->` }, { headers });
        assert.strictEqual(changed.status, 409);
        assert.strictEqual(changed.body["ok"], false);
        const bad = yield* upload(
          server,
          { html: HTML_DOC },
          { headers: { "Idempotency-Key": "bad key!" } },
        );
        assert.strictEqual(bad.status, 400);
      }),
    );

    it.effect("adds a new version to an existing draft and keeps the old one", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const first = created(yield* upload(server, { html: HTML_DOC })).body;
        const second = created(
          yield* upload(server, {
            html: HTML_DOC.replace("Body", "Body two"),
            draftId: first["draftId"],
          }),
        ).body;
        assert.deepStrictEqual([second["draftId"], second["versionNumber"]], [first["draftId"], 2]);
        const old = yield* text(server, `/d/${first["draftId"]}/v/1/raw`);
        assert.strictEqual(old.text, HTML_DOC);
      }),
    );

    it.effect("keeps the version and updatedAt when the content hash is unchanged", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const doc = `<title>Same</title>${VIEWPORT}<p>Body</p>`;
        const first = created(yield* upload(server, { html: doc, slug: "dedup-plan" })).body;
        const find = (list: ApiRes) =>
          // oxlint-disable-next-line typescript/no-explicit-any -- JSON draft rows
          list.body["drafts"].find((item: any) => item.draftId === first["draftId"]);
        const before = find(yield* api(server, "/api/drafts"));
        const dup = yield* upload(server, {
          html: doc,
          draftId: first["draftId"],
          description: "Added note",
        });
        assert.strictEqual(dup.status, 200);
        assert.strictEqual(dup.body["unchanged"], true);
        assert.strictEqual(dup.body["versionNumber"], 1);
        const after = find(yield* api(server, "/api/drafts"));
        assert.strictEqual(after.updatedAt, before.updatedAt);
        assert.strictEqual(after.description, "Added note");
      }),
    );

    it.effect("refuses anonymous and wrong-token uploads with no-store", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        assert.strictEqual(
          (yield* upload(server, { html: HTML_DOC }, { token: null })).status,
          401,
        );
        assert.strictEqual(
          (yield* upload(server, { html: HTML_DOC }, { token: "not-the-token" })).status,
          401,
        );
        const res = yield* api(server, "/api/uploads", { json: { html: HTML_DOC }, token: null });
        assert.strictEqual(res.headers["cache-control"], "no-store");
        assert.deepStrictEqual(res.body, { ok: false, error: "Missing or invalid API token." });
      }),
    );

    it.effect("identifies the bootstrap key as the local admin", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const me = yield* api(server, "/api/me");
        assert.strictEqual(me.status, 200);
        assert.deepStrictEqual(
          [me.body["accountId"], me.body["apiKeyId"], me.body["instanceRole"]],
          ["local", "bootstrap", "admin"],
        );
      }),
    );

    it.effect("creates, uses and revokes a named key", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* api(server, "/api/api-keys", { json: { name: "ci key" } });
        assert.strictEqual(made.status, 201);
        const key: string = made.body["token"];
        assert.isTrue(key.startsWith("pb_"));
        assert.notInclude((yield* send(server, "/api/api-keys")).text, key);
        assert.strictEqual((yield* upload(server, { html: HTML_DOC }, { token: key })).status, 201);
        const revoke = yield* api(server, `/api/api-keys/${made.body["apiKey"]["id"]}/revoke`, {
          json: {},
        });
        assert.strictEqual(revoke.status, 200);
        assert.strictEqual((yield* upload(server, { html: HTML_DOC }, { token: key })).status, 401);
        assert.strictEqual((yield* api(server, "/api/me", { token: key })).status, 401);
      }),
    );

    it.effect("tags, archives and favorites a draft", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draft: string = created(
          yield* upload(server, { html: HTML_DOC, tags: ["Alpha", "beta"] }),
        ).body["draftId"];
        const patch = yield* api(server, `/api/drafts/${draft}`, {
          method: "PATCH",
          json: { addTags: ["gamma"], removeTags: ["beta"] },
        });
        assert.strictEqual(patch.status, 200);
        assert.deepStrictEqual([...patch.body["draft"]["tags"]].sort(), ["alpha", "gamma"]);
        const ids = (list: ApiRes): Array<string> =>
          // oxlint-disable-next-line typescript/no-explicit-any -- JSON draft rows
          list.body["drafts"].map((item: any) => item.draftId);
        assert.include(ids(yield* api(server, "/api/drafts?tag=gamma")), draft);
        const archive = yield* api(server, `/api/drafts/${draft}`, {
          method: "PATCH",
          json: { archived: true },
        });
        assert.strictEqual(archive.status, 200);
        assert.notInclude(ids(yield* api(server, "/api/drafts?view=active")), draft);
        assert.include(ids(yield* api(server, "/api/drafts?view=archived")), draft);
        assert.strictEqual(
          (yield* api(server, `/api/drafts/${draft}`, {
            method: "PATCH",
            json: { archived: false },
          })).status,
          200,
        );
        assert.include(ids(yield* api(server, "/api/drafts?view=active")), draft);
        const fav = yield* api(server, `/api/drafts/${draft}/favorite`, {
          json: { favorite: true },
        });
        assert.deepStrictEqual([fav.status, fav.body["favorite"]], [200, true]);
        assert.include(ids(yield* api(server, "/api/drafts?view=favorites")), draft);
        const unfav = yield* api(server, `/api/drafts/${draft}/favorite`, {
          json: { favorite: false },
        });
        assert.deepStrictEqual([unfav.status, unfav.body["favorite"]], [200, false]);
        assert.strictEqual(
          (yield* api(server, `/api/drafts/${draft}/favorite`, { json: { favorite: "yes" } }))
            .status,
          400,
        );
        assert.strictEqual(
          (yield* api(server, `/api/drafts/${draft}`, { method: "PATCH", json: {} })).status,
          400,
        );
      }),
    );

    it.effect("searches full text and titles", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const needle: string = created(
          yield* upload(server, {
            html: `<title>Zephyrine report</title>${VIEWPORT}<p>quokkaflux inventory</p>`,
          }),
        ).body["draftId"];
        const other: string = created(
          yield* upload(server, {
            html: `<title>Other</title>${VIEWPORT}<p>unrelated words only</p>`,
          }),
        ).body["draftId"];
        const ids = (list: ApiRes): Array<string> =>
          // oxlint-disable-next-line typescript/no-explicit-any -- JSON draft rows
          list.body["drafts"].map((item: any) => item.draftId);
        const found = ids(yield* api(server, "/api/drafts?q=quokkaflux"));
        assert.include(found, needle);
        assert.notInclude(found, other);
        assert.include(ids(yield* api(server, "/api/drafts?q=Zephyrine")), needle);
        assert.deepStrictEqual(ids(yield* api(server, "/api/drafts?q=nosuchtermanywhere")), []);
      }),
    );

    it.effect("keeps scripted pages in a sandbox with no same-origin and warns the owner", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const doc =
          `<!doctype html><html><head>${VIEWPORT}<title>Interactive</title>` +
          '<link rel="stylesheet" href="https://cdn.example.test/style.css">' +
          '<script type="application/json">{"x":1}</script>' +
          '<script type="module">localStorage.setItem("k","v");fetch("/x");</script>' +
          '</head><body><button onclick="alert(1)">Go</button><img src="local.png"></body></html>';
        const uploaded = created(yield* upload(server, { html: doc })).body;
        const warnings: string = uploaded["warnings"].join("\n");
        for (const phrase of [
          "browser storage",
          "network requests",
          "alert/confirm/prompt",
          "local.png",
        ]) {
          assert.include(warnings, phrase);
        }
        const page = yield* text(server, `/d/${uploaded["draftId"]}`);
        assert.strictEqual(page.status, 200);
        const policy = csp(page.headers);
        assert.include(policy, "script-src 'unsafe-inline'");
        assert.include(policy, "script-src-attr 'unsafe-inline'");
        assert.include(policy, "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox");
        assert.notInclude(policy, "allow-same-origin");
        const dataOnly = created(
          yield* upload(server, {
            html: `<!doctype html>${VIEWPORT}<title>Data</title><script type="application/json">{"a":1}</script>`,
          }),
        ).body;
        const dataPage = yield* text(server, `/d/${dataOnly["draftId"]}`);
        assert.include(csp(dataPage.headers), "script-src 'none'");
        assert.notInclude(csp(dataPage.headers), "sandbox");
        const bads = [
          '<title>Bad</title><link rel="preload" href="https://example.test/a.css">',
          '<title>Bad</title><link rel="stylesheet" href="http://example.test/a.css">',
          '<title>Bad</title><script type="text/vbscript">x</script>',
          `<title>Deep</title>${"<div>".repeat(513)}x${"</div>".repeat(513)}`,
        ];
        for (const bad of bads) {
          const res = yield* upload(server, { html: bad });
          assert.strictEqual(res.status, 422, bad.slice(0, 60));
          assert.isAbove(res.body["issues"].length, 0);
        }
      }),
    );

    it.effect("reports a preflight check and slug status", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const empty = yield* api(server, "/api/check", { json: {} });
        assert.strictEqual(empty.status, 200);
        assert.strictEqual(empty.body["ok"], true);
        assert.isAbove(empty.body["limits"]["maxBytes"], 0);
        assert.isAbove(empty.body["limits"]["maxPages"], 0);
        assert.strictEqual(empty.body["capabilities"]["customUrls"], true);
        const bad = yield* api(server, "/api/check", {
          json: { html: "<title>X</title><iframe src='https://x.test'></iframe>", slug: "api" },
        });
        assert.strictEqual(bad.body["ok"], false);
        assert.strictEqual(bad.body["slug"]["status"], "unavailable");
        assert.isTrue(
          bad.body["issues"].some((issue: { code: string }) => issue.code === "blocked-tag"),
        );
        const free = yield* api(server, "/api/check", { json: { slug: "my-plan" } });
        assert.strictEqual(free.body["ok"], true);
        assert.strictEqual(free.body["slug"]["status"], "available");
      }),
    );

    it.effect("routes a multi-page folder with redirects, clean URLs and per-page CSP", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = (title: string, extra = "") => `${VIEWPORT}<title>${title}</title>${extra}`;
        const files = [
          { path: "index.html", html: page("Home", '<a href="guide">Guide</a>') },
          { path: "guide.html", html: page("Guide", "<script>console.log(1)</script>") },
          { path: "docs/index.html", html: page("Docs") },
        ];
        const made = created(yield* upload(server, { files, slug: "site-demo" })).body;
        assert.strictEqual(made["pages"].length, 3);
        assert.isTrue(made["versionUrl"].endsWith(`/d/${made["draftId"]}/v/1/`));
        const root = yield* text(server, "/d/site-demo");
        assert.deepStrictEqual([root.status, root.headers["location"]], [302, "/d/site-demo/"]);
        const raw = yield* text(server, "/d/site-demo/raw/");
        assert.deepStrictEqual([raw.status, raw.headers["location"]], [302, "/d/site-demo/raw"]);
        const index = yield* text(server, "/d/site-demo/");
        assert.strictEqual(index.status, 200);
        assert.include(index.text, "<title>Home</title>");
        assert.include(csp(index.headers), "script-src 'none'");
        const guide = yield* text(server, "/d/site-demo/guide");
        assert.strictEqual(guide.status, 200);
        assert.include(guide.text, "<title>Guide</title>");
        assert.include(csp(guide.headers), "sandbox allow-scripts");
        const docs = yield* text(server, "/d/site-demo/docs");
        assert.deepStrictEqual(
          [docs.status, docs.headers["location"]],
          [302, "/d/site-demo/docs/"],
        );
        const docsIndex = yield* text(server, "/d/site-demo/docs/");
        assert.strictEqual(docsIndex.status, 200);
        assert.include(docsIndex.text, "<title>Docs</title>");
        const missing = yield* upload(server, {
          files: [{ path: "other.html", html: "<title>X</title>" }],
        });
        assert.strictEqual(missing.status, 422);
        assert.isTrue(
          missing.body["issues"].some((issue: { code: string }) => issue.code === "missing-index"),
        );
      }),
    );

    it.effect("claims, updates, renames and releases a custom slug", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const first = created(
          yield* upload(server, { html: `<title>V1</title>${VIEWPORT}`, slug: "q4-plan" }),
        ).body;
        assert.strictEqual(first["slug"], "q4-plan");
        assert.isTrue(first["publicUrl"].endsWith("/d/q4-plan"));
        assert.isTrue(first["versionUrl"].endsWith(`/d/${first["draftId"]}/v/1`));
        const second = yield* upload(server, {
          html: `<title>V2</title>${VIEWPORT}`,
          slug: "q4-plan",
        });
        assert.strictEqual(second.status, 200);
        assert.deepStrictEqual(
          [second.body["draftId"], second.body["versionNumber"]],
          [first["draftId"], 2],
        );
        const renamed = yield* upload(server, {
          html: `<title>V2</title>${VIEWPORT}`,
          draftId: first["draftId"],
          slug: "q4-final",
        });
        assert.strictEqual(renamed.status, 200);
        assert.strictEqual(renamed.body["slug"], "q4-final");
        assert.strictEqual(renamed.body["unchanged"], true);
        assert.strictEqual(renamed.body["versionNumber"], 2);
        assert.strictEqual(
          (yield* api(server, "/api/drafts/q4-final", { method: "DELETE" })).status,
          200,
        );
        const reclaimed = yield* upload(server, {
          html: `<title>New</title>${VIEWPORT}`,
          slug: "q4-final",
        });
        assert.strictEqual(reclaimed.status, 201);
        for (const bad of ["ab", "ab--cd", "abcdefgh1234", "admin", "Bad_Slug"]) {
          const res = yield* upload(server, { html: "<title>X</title>", slug: bad });
          assert.strictEqual(res.status, 422, bad);
        }
      }),
    );

    it.effect("refuses every mXSS, CSS, SVG and MathML bypass in the corpus", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const bypasses = decodeStrings(readFileSync(BYPASSES, "utf8"));
        assert.isAbove(bypasses.length, 90);
        const accepted: Array<string> = [];
        for (const bad of bypasses) {
          const res = yield* upload(server, { html: bad });
          if (res.status !== 422) {
            accepted.push(`${res.status}: ${bad.slice(0, 100)}`);
          }
        }
        assert.deepStrictEqual(accepted, []);
      }),
    );

    it.effect(
      "accepts a self-closing SVG style, a flat list and an unclosed script, with warnings",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const svg = `${VIEWPORT}<title>SVG</title><svg><style/></svg><p>url(javascript:alert(1))</p>`;
          assert.strictEqual((yield* upload(server, { html: svg })).status, 201);
          const flat = `<title>Flat</title>${VIEWPORT}<ul>${"<li>item".repeat(600)}</ul>`;
          assert.strictEqual((yield* upload(server, { html: flat })).status, 201);
          const unclosed = `${VIEWPORT}<title>Unclosed</title><script>localStorage.setItem("a","b")`;
          const report = yield* api(server, "/api/check", { json: { html: unclosed } });
          assert.isTrue(
            report.body["issues"].some(
              (issue: { code: string }) => issue.code === "sandbox-storage",
            ),
          );
        }),
    );

    it.effect(
      "checks deeply nested markup without hanging",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const started = Date.now();
          const report = yield* api(server, "/api/check", {
            json: { html: `<title>Deep</title>${"<div>".repeat(10_000)}` },
          });
          assert.strictEqual(report.status, 200, JSON.stringify(report.body).slice(0, 200));
          assert.strictEqual(report.body["ok"], false);
          assert.isBelow(Date.now() - started, 10_000);
        }),
      20_000,
    );

    it.effect("rejects case-insensitive duplicates and file/folder collisions", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = (path: string) => ({ path, html: `<title>${path}</title>` });
        for (const files of [
          [page("index.html"), page("About.html"), page("about.html")],
          [page("index.html"), page("foo.html"), page("foo.html/bar.html")],
        ]) {
          assert.strictEqual((yield* upload(server, { files })).status, 422);
        }
      }),
    );

    it.effect("replays a multi-page upload with refreshed URLs after a slug rename", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const files = [
          { path: "index.html", html: "<title>MP</title>" },
          { path: "sub/page.html", html: "<title>Sub</title>" },
        ];
        const headers = { "Idempotency-Key": "mp-key-1" };
        const made = yield* upload(server, { files, slug: "reopen-site" }, { headers });
        assert.strictEqual(made.status, 201);
        const renamed = yield* upload(server, {
          files,
          draftId: made.body["draftId"],
          slug: "reopen-site-v2",
        });
        assert.strictEqual(renamed.status, 200);
        const replay = yield* upload(server, { files, slug: "reopen-site" }, { headers });
        assert.strictEqual(replay.status, 200);
        assert.strictEqual(replay.body["replayed"], true);
        assert.strictEqual(replay.body["slug"], "reopen-site-v2");
        assert.isTrue(
          replay.body["pages"].every((page: { url: string }) =>
            page.url.includes("/d/reopen-site-v2/"),
          ),
        );
        for (const bad of [
          "/d/reopen-site-v2/..",
          "/d/reopen-site-v2/%2e%2e",
          "/d/reopen-site-v2/sub%2fpage.html",
        ]) {
          assert.strictEqual((yield* text(server, bad)).status, 404, bad);
        }
        const source = yield* api(server, "/api/drafts/reopen-site-v2/source", { token: null });
        assert.strictEqual(source.status, 200);
        assert.strictEqual(source.body["owned"], false);
        assert.strictEqual(source.body["pages"].length, 2);
        yield* api(server, "/api/drafts/reopen-site-v2/disable", { json: {} });
        assert.strictEqual(
          (yield* api(server, "/api/drafts/reopen-site-v2/source", { token: null })).status,
          404,
        );
        yield* api(server, "/api/drafts/reopen-site-v2/enable", { json: {} });
        const owned = yield* api(server, "/api/drafts/reopen-site-v2/source");
        assert.strictEqual(owned.body["owned"], true);
        yield* api(server, "/api/drafts/reopen-site-v2", { method: "DELETE" });
        assert.strictEqual(
          (yield* api(server, "/api/drafts/reopen-site-v2/source", { token: null })).status,
          404,
        );
      }),
    );

    it.effect("sorts favorites first on the API and toggles them from the dashboard", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const first = created(
          yield* upload(server, { html: `<title>Older</title>${VIEWPORT}`, slug: "older-plan" }),
        ).body;
        const second = created(
          yield* upload(server, { html: `<title>Newer</title>${VIEWPORT}` }),
        ).body;
        const before = new Map(
          // oxlint-disable-next-line typescript/no-explicit-any -- JSON draft rows
          (yield* api(server, "/api/drafts")).body["drafts"].map((item: any) => [
            item.draftId,
            item.updatedAt,
          ]),
        );
        const fav = yield* api(server, "/api/drafts/older-plan/favorite", {
          json: { favorite: true },
        });
        assert.strictEqual(fav.body["favorite"], true);
        const drafts = (yield* api(server, "/api/drafts")).body["drafts"];
        assert.strictEqual(drafts[0]["draftId"], first["draftId"]);
        assert.strictEqual(drafts[0]["favorite"], true);
        assert.strictEqual(drafts[0]["updatedAt"], before.get(first["draftId"]));

        const page = yield* text(server, "/dashboard");
        const login = firstCookie(page);
        const csrf = /name="csrf" value="([^"]+)"/u.exec(page.text)?.[1] ?? "";
        const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
        const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
        const signIn = yield* text(server, "/auth/sign-in", {
          method: "POST",
          body: form({ csrf, next: "/dashboard", token: TOKEN }),
          headers: { ...FORM, Cookie: login },
        });
        assert.strictEqual(signIn.status, 303);
        const session = firstCookie(signIn);
        const dashboard = yield* text(server, "/dashboard", { headers: { Cookie: session } });
        assert.strictEqual(dashboard.status, 200);
        assert.include(dashboard.text, "<h2>Favorites</h2>");
        assert.include(dashboard.text, `/dashboard/drafts/${first["draftId"]}/unfavorite`);
        const csrf2 = /name="csrf" value="([^"]+)"/u.exec(dashboard.text)?.[1] ?? "";
        const toggle = yield* text(server, `/dashboard/drafts/${first["draftId"]}/unfavorite`, {
          method: "POST",
          body: form({ csrf: csrf2 }),
          headers: { ...FORM, Cookie: session },
        });
        assert.strictEqual(toggle.status, 303);
        const after = (yield* api(server, "/api/drafts")).body["drafts"];
        assert.strictEqual(after[0]["favorite"], false);
        assert.strictEqual(after[0]["draftId"], second["draftId"]);
      }),
    );
  });
});

describe("anonymous uploads", () => {
  it.layer(serverLayer({ args: ["--allow-anonymous-uploads"] }))("anonymous server", (it) => {
    it.effect("never lets an anonymous page run scripts or claim a slug", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const anon = yield* upload(
          server,
          { html: "<title>Anon</title><script>1+1</script>" },
          { token: null },
        );
        assert.strictEqual(anon.status, 201);
        const page = yield* text(server, `/d/${anon.body["draftId"]}`);
        assert.include(csp(page.headers), "script-src 'none'");
        assert.notInclude(csp(page.headers), "sandbox");
        const claim = yield* upload(
          server,
          { html: "<title>A</title>", slug: "anon-claim" },
          { token: null },
        );
        assert.strictEqual(claim.status, 403);
        const check = yield* api(server, "/api/check", {
          json: { slug: "anon-claim" },
          token: null,
        });
        assert.strictEqual(check.status, 200);
        assert.strictEqual(check.body["ok"], false);
        assert.strictEqual(check.body["capabilities"]["customUrls"], false);
        assert.strictEqual(check.body["slug"]["status"], "unavailable");
      }),
    );
  });
});

const POLICY = JSON.stringify({
  legacy_workspace: "owner",
  default_workspace: "collab",
  rules: [{ match: { email: "zach@example.test" }, workspaces: { collab: "editor" } }],
});

describe("sharing and visibility", () => {
  it.layer(
    serverLayer({
      files: { "policy.json": POLICY },
      args: [
        "--rbac-policy-file",
        "{dir}/policy.json",
        "--viewer-auth-mode",
        "session",
        "--max-visibility",
        "authenticated",
      ],
    }),
  )("session viewer with a policy", (it) => {
    it.effect("enforces visibility, the server maximum and grants", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draft: string = created(
          yield* upload(server, { html: HTML_DOC, visibility: "private" }),
        ).body["draftId"];
        const anon = yield* text(server, `/d/${draft}`);
        assert.strictEqual(anon.status, 302);
        assert.include(anon.headers["location"] ?? "", `/auth/sign-in?next=/d/${draft}`);
        assert.strictEqual((yield* text(server, `/d/${draft}/raw`)).status, 302);
        const sharing = yield* api(server, `/api/drafts/${draft}/sharing`);
        assert.strictEqual(sharing.status, 200);
        assert.deepStrictEqual(
          [sharing.body["visibility"], sharing.body["maxVisibility"]],
          ["private", "authenticated"],
        );
        const tooWide = yield* api(server, `/api/drafts/${draft}/sharing`, {
          json: { visibility: "link" },
        });
        assert.strictEqual(tooWide.status, 422);
        const widened = yield* api(server, `/api/drafts/${draft}/sharing`, {
          json: { visibility: "authenticated" },
        });
        assert.deepStrictEqual(
          [widened.status, widened.body["visibility"]],
          [200, "authenticated"],
        );
        const grant = yield* api(server, `/api/drafts/${draft}/sharing/grants`, {
          json: { type: "email", value: "Pal@Example.test", role: "viewer" },
        });
        assert.strictEqual(grant.status, 200);
        assert.isTrue(
          grant.body["grants"].some(
            (item: { type: string; value: string }) =>
              item.type === "email" && item.value === "pal@example.test",
          ),
        );
        const revoke = yield* api(server, `/api/drafts/${draft}/sharing/grants`, {
          method: "DELETE",
          json: { type: "email", value: "pal@example.test" },
        });
        assert.strictEqual(revoke.status, 200);
        assert.deepStrictEqual(revoke.body["grants"], []);
        assert.strictEqual(
          (yield* api(server, `/api/drafts/${draft}/sharing`, { token: "no-such-token" })).status,
          401,
        );
      }),
    );
  });

  it.layer(serverLayer({ args: ["--viewer-auth-mode", "session"] }))(
    "session viewer with the default maximum",
    (it) => {
      it.effect("asks every reader to sign in, even for a link draft", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const draft: string = created(
            yield* upload(server, { html: HTML_DOC, visibility: "link" }),
          ).body["draftId"];
          const res = yield* text(server, `/d/${draft}`);
          assert.strictEqual(res.status, 302);
          assert.include(res.headers["location"] ?? "", `/auth/sign-in?next=/d/${draft}`);
        }),
      );
    },
  );

  it.layer(
    serverLayer({
      files: { "policy.json": POLICY },
      args: [
        "--trust-tailscale-identity",
        "--tailscale-viewer",
        "--owner-login",
        "owner@example.com",
        "--allowed-logins",
        "someone@example.com",
        "--auth-modes",
        "api_key,tailscale",
        "--viewer-auth-mode",
        "session",
        "--rbac-policy-file",
        "{dir}/policy.json",
      ],
    }),
  )("Tailscale login allow list", (it) => {
    it.effect("turns away a login that the list leaves out, even the owner", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draft: string = created(
          yield* upload(server, { html: HTML_DOC, visibility: "private" }),
        ).body["draftId"];
        const owner = yield* text(server, `/d/${draft}`, {
          proxy: true,
          headers: { "Tailscale-User-Login": "owner@example.com", "Tailscale-User-Name": "Owner" },
        });
        assert.include([302, 403, 404], owner.status);
        assert.notInclude(owner.text, "<p>Body</p>");
      }),
    );
  });

  it.layer(serverLayer({ args: ["--viewer-404-limit", "3"] }))("viewer miss limit", (it) => {
    it.effect("answers 429 with Retry-After after three misses and keeps probes up", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const statuses: number[] = [];
        let last = yield* text(server, "/d/missingdraft1");
        for (let tries = 0; tries < 6 && last.status === 404; tries += 1) {
          statuses.push(last.status);
          last = yield* text(server, "/d/missingdraft1");
        }
        assert.deepStrictEqual(statuses, [404, 404, 404]);
        assert.strictEqual(last.status, 429);
        assert.match(last.headers["retry-after"] ?? "", /^[1-9]\d*$/u);
        assert.strictEqual((yield* api(server, "/healthz", { token: null })).status, 200);
      }),
    );
  });

  it.layer(serverLayer())("network viewer", (it) => {
    it.effect("lets a link draft be read without sign-in and keeps the rest private", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const link: string = created(yield* upload(server, { html: HTML_DOC, visibility: "link" }))
          .body["draftId"];
        const open = yield* text(server, `/d/${link}`);
        assert.strictEqual(open.status, 200);
        assert.include(open.text, "<p>Body</p>");
        for (const visibility of ["workspace", "private"]) {
          const draft: string = created(yield* upload(server, { html: HTML_DOC, visibility })).body[
            "draftId"
          ];
          const res = yield* text(server, `/d/${draft}`);
          assert.strictEqual(res.status, 302, visibility);
          assert.include(res.headers["location"] ?? "", `/auth/sign-in?next=/d/${draft}`);
        }
      }),
    );
  });

  it.layer(
    serverLayer({
      files: { "policy.json": POLICY },
      args: [
        "--trust-tailscale-identity",
        "--tailscale-viewer",
        "--owner-login",
        "owner@example.com",
        "--redirect-view-base-url",
        "https://viewer.example.test",
        "--auth-modes",
        "api_key,tailscale",
        "--viewer-auth-mode",
        "session",
        "--rbac-policy-file",
        "{dir}/policy.json",
      ],
    }),
  )("passive Tailscale viewer", (it) => {
    it.effect("serves the owner on the proxy port and turns strangers away", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draft: string = created(
          yield* upload(server, { html: HTML_DOC, visibility: "private" }),
        ).body["draftId"];
        const owner = {
          "Tailscale-User-Login": "owner@example.com",
          "Tailscale-User-Name": "Owner",
        };
        const seen = yield* text(server, `/d/${draft}`, { proxy: true, headers: owner });
        assert.strictEqual(seen.status, 200);
        assert.include(seen.text, "<p>Body</p>");
        const stranger = {
          "Tailscale-User-Login": "stranger@example.com",
          "Tailscale-User-Name": "Stranger",
        };
        const denied = yield* text(server, `/d/${draft}`, { proxy: true, headers: stranger });
        assert.include([302, 403, 404], denied.status);
        assert.notInclude(denied.text, "<p>Body</p>");
        const bare = yield* text(server, `/d/${draft}`, { proxy: true });
        assert.include([302, 403, 404], bare.status);
        assert.notInclude(bare.text, "<p>Body</p>");
      }),
    );

    it.effect("redirects viewers on the direct port with 308 and keeps probes there", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draft: string = created(yield* upload(server, { html: HTML_DOC })).body["draftId"];
        const view = yield* text(server, `/d/${draft}`);
        assert.deepStrictEqual(
          [view.status, view.headers["location"]],
          [308, `https://viewer.example.test/d/${draft}`],
        );
        const raw = yield* text(server, `/d/${draft}/raw?x=1`);
        assert.deepStrictEqual(
          [raw.status, raw.headers["location"]],
          [308, `https://viewer.example.test/d/${draft}/raw?x=1`],
        );
        assert.strictEqual((yield* api(server, "/healthz", { token: null })).status, 200);
      }),
    );

    it.effect("uses the first of two duplicate Tailscale-User-Login headers", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draft: string = created(
          yield* upload(server, { html: HTML_DOC, visibility: "private" }),
        ).body["draftId"];
        const view = (first: string, second: string) =>
          text(server, `/d/${draft}`, {
            proxy: true,
            headers: { "Tailscale-User-Login": [first, second] },
          });
        const owner = yield* view("owner@example.com", "stranger@example.com");
        assert.strictEqual(owner.status, 200);
        assert.include(owner.text, "<p>Body</p>");
        const stranger = yield* view("stranger@example.com", "owner@example.com");
        assert.include([302, 403, 404], stranger.status);
        assert.notInclude(stranger.text, "<p>Body</p>");
      }),
    );

    it.effect("keeps a slug owned by the account that claimed it", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        // A second account signs in through the proxy with its own Tailscale identity.
        const other = {
          "Tailscale-User-Login": "zach@example.test",
          "Tailscale-User-Name": "Zach",
        };
        const proxied = (path: string, req: Req = {}) =>
          send(server, path, {
            accept: "text/html",
            token: null,
            proxy: true,
            headers: other,
            ...req,
          });
        const page = yield* proxied("/auth/sign-in");
        assert.strictEqual(page.status, 200);
        const csrf = /name="csrf" value="([^"]+)"/u.exec(page.text)?.[1] ?? "";
        const signIn = yield* proxied("/auth/sign-in", {
          method: "POST",
          body: new URLSearchParams({ csrf, next: "/dashboard", method: "tailscale" }).toString(),
          headers: {
            ...other,
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: firstCookie(page),
          },
        });
        assert.strictEqual(signIn.status, 303);
        const cookie = firstCookie(signIn);
        const dash = yield* proxied("/dashboard", { headers: { Cookie: cookie } });
        assert.strictEqual(dash.status, 200);
        const csrf2 = /name="csrf" value="([^"]+)"/u.exec(dash.text)?.[1] ?? "";
        const minted = yield* proxied("/cli/auth/keys", {
          method: "POST",
          body: new URLSearchParams({ csrf: csrf2, name: "zach" }).toString(),
          headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
        });
        assert.strictEqual(minted.status, 200);
        const otherToken = /pb_[A-Za-z0-9_-]+/u.exec(minted.text)?.[0] ?? "";
        assert.isAbove(otherToken.length, 10);
        const mine = yield* upload(server, {
          html: `<title>Mine</title>${VIEWPORT}`,
          slug: "owned-plan",
        });
        assert.strictEqual(mine.status, 201);
        const steal = yield* upload(
          server,
          { html: `<title>Steal</title>${VIEWPORT}`, slug: "owned-plan" },
          { token: otherToken },
        );
        assert.strictEqual(steal.status, 409);
        const check = yield* api(server, "/api/check", {
          json: { slug: "owned-plan" },
          token: otherToken,
        });
        assert.strictEqual(check.body["slug"]["status"], "taken");
        assert.strictEqual(check.body["ok"], false);
        assert.strictEqual(
          (yield* api(server, "/api/drafts/owned-plan", { method: "DELETE" })).status,
          200,
        );
        const claimed = yield* upload(
          server,
          { html: `<title>New</title>${VIEWPORT}`, slug: "owned-plan" },
          { token: otherToken },
        );
        assert.strictEqual(claimed.status, 201);
      }),
    );
  });
});
