/**
 * The built-in `sheet` editor ships through the server: the typed bundle is `types/sheet.<hash8>.js`,
 * the build is byte-stable, the registry finds it by type, and a sheet artifact runs it under
 * policy (c) with no inline script and no `'unsafe-inline'` in `script-src`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { sheetEntryHtml } from "@pressbed/editors/sheet-page";
import { buildArtifactFiles } from "../src/artifacts/bundle.ts";
import { registerArtifactAssets, typedBundlePath } from "../src/artifacts/registry.ts";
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

const SHEET_BUNDLE = /^types\/sheet\.[0-9a-f]{8}\.js$/u;

describe("built sheet bundle", () => {
  const files = buildArtifactFiles();
  const names = Array.from(files.keys()).filter((name) => SHEET_BUNDLE.test(name));

  it("is one hashed file of real editor size, and the doc and sheet bundles differ", () => {
    assert.lengthOf(names, 1);
    const sheet = files.get(names[0] ?? "");
    assert.isAbove(sheet?.length ?? 0, 100_000, "the real editor, not a stand-in");
    const docName = Array.from(files.keys()).find((name) => name.startsWith("types/doc."));
    assert.notStrictEqual(docName, names[0]);
  });

  it("is byte-stable: a second build names the same file with the same hash", () => {
    const again = buildArtifactFiles();
    const second = Array.from(again.keys()).filter((name) => SHEET_BUNDLE.test(name));
    assert.deepEqual(second, names);
    assert.strictEqual(
      sha256(again.get(second[0] ?? "") ?? new Uint8Array()),
      sha256(files.get(names[0] ?? "") ?? new Uint8Array()),
    );
  });

  it("is found by the registry under the sheet type and no other", () => {
    registerArtifactAssets(files);
    assert.strictEqual(typedBundlePath("sheet"), names[0]);
    assert.match(String(typedBundlePath("doc")), /^types\/doc\./u);
  });

  it("holds no eval and no Function constructor, so formulas can never reach either", () => {
    const text = decode(files.get(names[0] ?? ""));
    assert.notMatch(text, /\beval\s*\(/u);
    assert.notMatch(text, /new Function\s*\(/u);
    assert.notMatch(text, /\bFunction\s*\(\s*["'`]/u);
  });

  it("reaches no network host of its own", () => {
    const text = decode(files.get(names[0] ?? ""));
    assert.notMatch(
      text,
      /https?:\/\/(?!www\.w3\.org|localhost)[a-z0-9.-]+\.[a-z]{2,}\/[^"'`\s]*\.(?:js|css)\b/iu,
    );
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

const sheetLease = (server: Running, index: string) =>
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
        title: "A sheet",
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", ["sheet", id]);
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

describe("sheet editor over HTTP", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("T-SHEET", (it) => {
    it.effect("serves the hashed bundle and runs the entry under policy (c)", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        // The build is byte-stable, so the server (a separate process) names the same file.
        const bundle = Array.from(buildArtifactFiles().keys()).find((name) =>
          name.startsWith("types/sheet."),
        );
        assert.match(String(bundle), SHEET_BUNDLE);
        const art = yield* sheetLease(
          server,
          sheetEntryHtml(String(bundle), "Budget", "a,b\n1,=A2+1\n"),
        );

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
        // A script tag either names a listed source or is a data block a browser never runs.
        const tags = Array.from(entry.text.matchAll(/<script\b[^>]*>/giu), (match) => match[0]);
        assert.isAbove(tags.length, 1);
        for (const tag of tags) {
          assert.isTrue(/\ssrc="/u.test(tag) || /\stype="text\/csv"/u.test(tag), tag);
        }
        assert.include(entry.text, `<script src="/_/${bundle}">`);
        assert.include(entry.text, 'id="csv"');
      }),
    );
  });
});
