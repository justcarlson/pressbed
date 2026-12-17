/**
 * The built-in `doc` editor ships through the server: `kit.css` is the real Pigment kit, the typed
 * bundle is `types/doc.<hash8>.js`, and a doc artifact runs it under policy (c) with no inline
 * script and no `'unsafe-inline'` in `script-src`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { docEntryHtml } from "@pressbed/editors/doc-page";
import { KIT_CSS } from "@pressbed/editors/kit-css";
import { buildArtifactFiles } from "../src/artifacts/bundle.ts";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (data: Uint8Array | undefined): string =>
  data === undefined ? "" : new TextDecoder().decode(data);

describe("built artifact files", () => {
  const files = buildArtifactFiles();

  it("ships the real kit.css and a hashed doc bundle", () => {
    assert.strictEqual(decode(files.get("kit.css")), KIT_CSS);
    const names = [...files.keys()].filter((name) => /^types\/doc\.[0-9a-f]{8}\.js$/u.test(name));
    assert.lengthOf(names, 1);
    const doc = files.get(names[0] ?? "");
    assert.isAbove(doc?.length ?? 0, 100_000, "the real editor, not a stand-in");
    // Every built-in typed editor ships a real bundle: no stand-in is left.
    for (const type of ["doc", "sheet", "design", "slides", "whiteboard"]) {
      const real = [...files.keys()].find((name) => name.startsWith(`types/${type}.`));
      assert.isDefined(real, type);
      assert.isAbove(files.get(real ?? "")?.length ?? 0, 10_000, type);
    }
  });

  it("builds the doc bundle without eval or Function", () => {
    const name = [...files.keys()].find((key) => key.startsWith("types/doc."));
    const text = decode(files.get(name ?? ""));
    assert.notMatch(text, /\beval\s*\(/u);
    assert.notMatch(text, /new Function\s*\(/u);
  });

  it("makes the entry page without a script of its own", () => {
    const html = docEntryHtml("types/doc.0123abcd.js");
    const scripts = [...html.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
    assert.deepEqual(scripts, [
      '<script src="/_/shot.js">',
      '<script src="/_/types/doc.0123abcd.js">',
    ]);
    assert.notMatch(html, /<script(?![^>]*\ssrc=)/iu);
    assert.notMatch(html, /\son[a-z]+\s*=/iu);
    assert.include(html, '<base href="project/">');
    assert.include(html, '<link rel="stylesheet" href="/_/kit.css">');
  });
});

const sql = (server: Running, text: string, params: ReadonlyArray<string | number>) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(server.dir, "data", "pressbed.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(text).run(...params);
    db.close();
  });

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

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

const docLease = (server: Running, index: string) =>
  Effect.gen(function* () {
    const files = { "index.html": bytesOf(index) };
    for (const data of Object.values(files)) {
      const stored = yield* api(server, `/api/blobs/${sha256(data)}`, {
        method: "PUT",
        bytes: data,
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.strictEqual(stored.status, 200);
    }
    const made = yield* api(server, "/api/sites", {
      json: {
        files: Object.entries(files).map(([path, data]) => ({ path, sha256: sha256(data) })),
        title: "A document",
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", ["doc", id]);
    const cookie = yield* signIn(server);
    const res = yield* send(server, `/f/${id}`, {
      accept: "text/html",
      token: null,
      headers: { Cookie: cookie },
    });
    const src = /<iframe[^>]*\ssrc="([^"]+)"/u.exec(res.text)?.[1];
    assert.isDefined(src, res.text.slice(0, 300));
    const url = new URL(String(src).replaceAll("&amp;", "&"));
    return { token: url.pathname.split("/")[2] ?? "", origin: url.origin };
  });

const siteGet = (server: Running, path: string, headers: Record<string, string> = {}) =>
  send(server, path, { site: true, token: null, accept: "*/*", headers });

describe("doc editor over HTTP", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("T-DOC", (it) => {
    it.effect("serves kit.css and the hashed bundle, and runs the entry under policy (c)", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        // The build is byte-stable, so the server (a separate process) names the same file.
        const bundle = [...buildArtifactFiles().keys()].find((name) =>
          name.startsWith("types/doc."),
        );
        assert.isDefined(bundle);
        assert.match(String(bundle), /^types\/doc\.[0-9a-f]{8}\.js$/u);
        const art = yield* docLease(server, docEntryHtml(String(bundle)));

        const kit = yield* siteGet(server, "/_/kit.css");
        assert.strictEqual(kit.status, 200);
        assert.include(kit.headers["content-type"] ?? "", "text/css");
        assert.strictEqual(kit.text, KIT_CSS);

        const js = yield* siteGet(server, `/_/${bundle}`);
        assert.strictEqual(js.status, 200);
        assert.include(js.headers["content-type"] ?? "", "text/javascript");
        assert.include(js.headers["cache-control"] ?? "", "immutable");
        assert.isAbove(js.text.length, 100_000);

        const entry = yield* siteGet(server, `/c/${art.token}/index.html`, {
          "Sec-Fetch-Dest": "iframe",
        });
        assert.strictEqual(entry.status, 200);
        const csp = entry.headers["content-security-policy"] ?? "";
        const scriptSrc = /script-src[^;]*/u.exec(csp)?.[0] ?? "";
        assert.include(scriptSrc, `${art.origin}/_/${bundle}`);
        assert.include(scriptSrc, `${art.origin}/_/rt.js`);
        assert.notInclude(scriptSrc, "unsafe-inline");
        assert.notInclude(scriptSrc, "unsafe-eval");
        assert.include(csp, `style-src 'unsafe-inline' ${art.origin}/c/${art.token}/`);
        assert.include(csp, "frame-src https://www.youtube-nocookie.com https://player.vimeo.com");
        // Every script tag the browser will see names a source the policy lists.
        const tags = [...entry.text.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
        assert.isAbove(tags.length, 1);
        for (const tag of tags) {
          assert.match(tag, /\ssrc="/u, tag);
        }
        assert.include(entry.text, `<script src="/_/${bundle}">`);
      }),
    );
  });
});
