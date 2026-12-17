/**
 * The built-in `slides` and `whiteboard` editors ship through the server: each is a real bundle
 * named `types/<type>.<hash8>.js`, built the same way on every run, free of `eval` and `Function`,
 * and served under the typed policy with no inline script and no `'unsafe-inline'` in `script-src`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { slidesEntryHtml } from "@pressbed/editors/slides";
import { whiteboardEntryHtml } from "@pressbed/editors/whiteboard";
import { buildArtifactFiles } from "../src/artifacts/bundle.ts";
import {
  isServedAssetPath,
  registerArtifactAssets,
  typedBundlePath,
} from "../src/artifacts/registry.ts";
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

const EDITORS = [
  { type: "slides", entry: slidesEntryHtml },
  { type: "whiteboard", entry: whiteboardEntryHtml },
] as const;

const HASHED = /^types\/[a-z]+\.[0-9a-f]{8}\.js$/u;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (data: Uint8Array | undefined): string =>
  data === undefined ? "" : new TextDecoder().decode(data);

const bundleName = (files: ReadonlyMap<string, Uint8Array>, type: string): string => {
  const names = [...files.keys()].filter((name) => name.startsWith(`types/${type}.`));
  assert.lengthOf(names, 1, type);
  return names[0] ?? "";
};

describe("built slides and whiteboard bundles", () => {
  const first = buildArtifactFiles();

  for (const { type } of EDITORS) {
    it(`ships a real hashed ${type} bundle that the registry serves`, () => {
      const name = bundleName(first, type);
      assert.match(name, HASHED);
      assert.isTrue(isServedAssetPath(name), name);
      assert.isAbove(first.get(name)?.length ?? 0, 20_000, "the real editor, not a stand-in");
      registerArtifactAssets(first);
      assert.strictEqual(typedBundlePath(type), name);
    });

    it(`builds the ${type} bundle the same way twice`, () => {
      const again = buildArtifactFiles();
      const name = bundleName(first, type);
      assert.strictEqual(bundleName(again, type), name);
      assert.deepEqual(again.get(name), first.get(name));
    });

    it(`builds the ${type} bundle without eval or Function`, () => {
      const text = decode(first.get(bundleName(first, type)));
      assert.notMatch(text, /\beval\s*\(/u);
      assert.notMatch(text, /new Function\s*\(/u);
    });
  }

  it("keeps the two names apart, and leaves `preview` out of the types", () => {
    assert.notStrictEqual(bundleName(first, "slides"), bundleName(first, "whiteboard"));
    assert.isUndefined([...first.keys()].find((name) => name.startsWith("types/preview.")));
  });

  for (const { type, entry } of EDITORS) {
    it(`makes the ${type} entry page without a script of its own`, () => {
      const name = bundleName(first, type);
      const html = entry(name);
      const scripts = [...html.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
      assert.deepEqual(scripts, ['<script src="/_/shot.js">', `<script src="/_/${name}">`]);
      assert.notMatch(html, /<script(?![^>]*\ssrc=)/iu);
      assert.notMatch(html, /\son[a-z]+\s*=/iu);
      assert.include(html, '<link rel="stylesheet" href="/_/kit.css">');
    });
  }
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

const lease = (server: Running, type: string, index: string) =>
  Effect.gen(function* () {
    const data = bytesOf(index);
    const stored = yield* api(server, `/api/blobs/${sha256(data)}`, {
      method: "PUT",
      bytes: data,
      headers: { "Content-Type": "application/octet-stream" },
    });
    assert.strictEqual(stored.status, 200);
    const made = yield* api(server, "/api/sites", {
      json: {
        files: [{ path: "index.html", sha256: sha256(data) }],
        title: `A ${type}`,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", [type, id]);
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

describe("slides and whiteboard editors over HTTP", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("T-SLIDES-WB", (it) => {
    for (const { type, entry } of EDITORS) {
      it.effect(`serves the ${type} bundle and runs its entry under the typed policy`, () =>
        Effect.gen(function* () {
          const server = yield* Server;
          // The build is byte-stable, so the server (a separate process) names the same file.
          const bundle = bundleName(buildArtifactFiles(), type);
          const art = yield* lease(server, type, entry(bundle));

          const js = yield* siteGet(server, `/_/${bundle}`);
          assert.strictEqual(js.status, 200);
          assert.include(js.headers["content-type"] ?? "", "text/javascript");
          assert.include(js.headers["cache-control"] ?? "", "immutable");
          assert.isAbove(js.text.length, 20_000);
          assert.notMatch(js.text, /\beval\s*\(/u);
          assert.notMatch(js.text, /new Function\s*\(/u);

          const page = yield* siteGet(server, `/c/${art.token}/index.html`, {
            "Sec-Fetch-Dest": "iframe",
          });
          assert.strictEqual(page.status, 200);
          const csp = page.headers["content-security-policy"] ?? "";
          const scriptSrc = /script-src[^;]*/u.exec(csp)?.[0] ?? "";
          assert.include(scriptSrc, `${art.origin}/_/${bundle}`);
          assert.include(scriptSrc, `${art.origin}/_/rt.js`);
          assert.include(scriptSrc, `${art.origin}/_/shot.js`);
          assert.notInclude(scriptSrc, "unsafe-inline");
          assert.notInclude(scriptSrc, "unsafe-eval");
          // Every script tag the browser sees names a source the policy lists.
          const tags = [...page.text.matchAll(/<script\b[^>]*>/giu)].map((match) => match[0]);
          assert.isAbove(tags.length, 1);
          for (const tag of tags) {
            assert.match(tag, /\ssrc="/u, tag);
          }
          assert.include(page.text, `<script src="/_/${bundle}">`);
        }),
      );
    }
  });
});
