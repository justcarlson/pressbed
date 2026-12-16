/**
 * The Content-Security-Policy and the HTTP surface of artifact serving on the site listener:
 * `/c/<lease>/<path>` and `/_/*`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Res, Running } from "./support/blackbox.ts";
import {
  artifactCsp,
  cdnOriginsFor,
  INTERACTIVE_CDN_ALLOWLIST,
} from "../src/http/artifact-site.ts";
import { SITE_SANDBOX_CSP } from "../src/http/site.ts";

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

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

// --- Policy strings ------------------------------------------------------------------------------

const SHELL = "https://pb.example";
const SITE = "https://site.example";
const TOKEN_X = "TOK";
/** A CSP path source matches a folder only with the trailing slash: `/c/<t>` matches that URL alone. */
const OWN = `${SITE}/c/${TOKEN_X}/`;
const DOC_FRAMES = "https://www.youtube-nocookie.com https://player.vimeo.com";

const policy = (
  artifactType: string,
  mode: "full" | "preview" = "full",
  typedBundle?: string,
): string =>
  artifactCsp({ shell: SHELL, site: SITE, token: TOKEN_X, artifactType, mode, typedBundle });

describe("artifactCsp", () => {
  it("T-CSP-B: an interactive page", () => {
    assert.strictEqual(
      policy("page"),
      [
        "sandbox allow-scripts allow-forms allow-modals allow-downloads",
        "default-src 'none'",
        `script-src 'unsafe-inline' ${OWN} ${SITE}/_/rt.js ${SITE}/_/shot.js ${SITE}/_/lib/`,
        `style-src 'unsafe-inline' ${OWN} ${SITE}/_/kit.css`,
        `font-src data: ${OWN} ${SITE}/_/hanken.woff2`,
        `img-src data: blob: ${OWN}`,
        `media-src data: blob: ${OWN}`,
        `connect-src ${OWN} ${SITE}/_/kit.css ${SITE}/_/hanken.woff2`,
        "frame-src 'none'",
        "form-action 'none'",
        `base-uri ${OWN}`,
        `frame-ancestors ${SHELL}`,
      ].join("; "),
    );
  });

  it("T-CSP-C: a typed artifact runs its bundle and no inline script", () => {
    const csp = policy("sheet", "full", "types/sheet.0123abcd.js");
    assert.include(
      csp,
      `script-src ${OWN} ${SITE}/_/rt.js ${SITE}/_/shot.js ${SITE}/_/types/sheet.0123abcd.js;`,
    );
    assert.notMatch(/script-src[^;]*/u.exec(csp)?.[0] ?? "", /unsafe-inline/u);
    assert.notInclude(csp, "/_/lib/");
    assert.include(csp, "style-src 'unsafe-inline'");
    assert.include(csp, "frame-src 'none'");
    // Without a bundle in the registry the list still names the runtime only.
    assert.include(policy("sheet"), `script-src ${OWN} ${SITE}/_/rt.js ${SITE}/_/shot.js;`);
  });

  it("T-CSP-C: a doc may frame two video players and nothing else", () => {
    const csp = policy("doc", "full", "types/doc.0123abcd.js");
    assert.include(csp, `frame-src ${DOC_FRAMES};`);
    for (const other of ["design", "slides", "sheet", "whiteboard", "page"]) {
      assert.include(policy(other), "frame-src 'none'", other);
    }
  });

  it("T-CSP-OWN: every own-folder source ends in a slash, so a subresource matches it", () => {
    for (const type of ["page", "sheet", "doc"]) {
      const csp = policy(type);
      const sources = csp.split(/[;\s]+/u).filter((item) => item.includes("/c/TOK"));
      assert.isAbove(sources.length, 0, type);
      for (const source of sources) {
        assert.strictEqual(source, OWN, `${type}: ${source}`);
      }
    }
  });

  it("T-CSP-D: project files of a typed artifact are inert too", () => {
    const inert = (type: string) =>
      artifactCsp({
        shell: SHELL,
        site: SITE,
        token: TOKEN_X,
        artifactType: type,
        mode: "full",
        inert: true,
      });
    for (const type of ["doc", "design", "sheet", "page"]) {
      assert.strictEqual(
        inert(type),
        `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${SHELL}`,
        type,
      );
    }
  });

  it("T-CSP-D: a project is inert", () => {
    for (const type of ["project", "project/web"]) {
      assert.strictEqual(
        policy(type),
        `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${SHELL}`,
        type,
      );
    }
  });

  it("T-CSP-E: a preview drops the powers of a full page", () => {
    const csp = policy("page", "preview");
    assert.isTrue(csp.startsWith("sandbox allow-scripts; default-src 'none'"));
    assert.include(csp, "media-src 'none'");
    assert.notInclude(csp, "allow-forms");
    assert.notInclude(csp, "allow-modals");
    assert.notInclude(csp, "allow-downloads");
    assert.include(csp, `frame-ancestors ${SHELL}`);
  });

  it("T-CSP-G: only the shell may frame, scripts have no wildcard, and the sandbox stays", () => {
    for (const type of ["page", "doc", "sheet", "project", "project/web"]) {
      for (const mode of ["full", "preview"] as const) {
        const csp = policy(type, mode);
        assert.isTrue(csp.startsWith("sandbox"), `${type}/${mode}`);
        assert.notInclude(csp, "allow-same-origin");
        assert.notInclude(csp, "allow-top-navigation");
        assert.notInclude(csp, "allow-popups");
        assert.notInclude(csp, "'unsafe-eval'");
        assert.match(csp, new RegExp(`frame-ancestors ${SHELL}$`, "u"));
        assert.notStrictEqual(csp, SITE_SANDBOX_CSP);
        assert.notInclude(csp, "script-src *");
        assert.notInclude(csp, "https:;");
      }
    }
  });

  it("T-CSP-NOCDN: no third party host, with the switch off or on", () => {
    assert.deepStrictEqual(cdnOriginsFor(undefined), []);
    assert.deepStrictEqual(cdnOriginsFor("off"), []);
    assert.deepStrictEqual(cdnOriginsFor("allowlist"), INTERACTIVE_CDN_ALLOWLIST);
    for (const host of ["cdn.tailwindcss.com", "fonts.googleapis.com", "fonts.gstatic.com"]) {
      assert.notInclude(INTERACTIVE_CDN_ALLOWLIST.join(" "), host);
      assert.notInclude(policy("page"), host);
    }
    assert.strictEqual(
      artifactCsp({
        shell: SHELL,
        site: SITE,
        token: TOKEN_X,
        artifactType: "page",
        mode: "full",
        thirdParty: cdnOriginsFor("allowlist"),
      }),
      policy("page"),
      "an empty allowlist adds nothing",
    );
  });

  it("names a configured third party in script and style sources of a page only", () => {
    const csp = artifactCsp({
      shell: SHELL,
      site: SITE,
      token: TOKEN_X,
      artifactType: "page",
      mode: "full",
      thirdParty: ["https://cdn.example"],
    });
    assert.include(csp, `${SITE}/_/lib/ https://cdn.example;`);
    assert.include(csp, `${SITE}/_/kit.css https://cdn.example;`);
    const typed = artifactCsp({
      shell: SHELL,
      site: SITE,
      token: TOKEN_X,
      artifactType: "sheet",
      mode: "full",
      thirdParty: ["https://cdn.example"],
    });
    assert.notInclude(typed.replace(/script-src[^;]*;/u, ""), "cdn.example");
  });
});

// --- HTTP ----------------------------------------------------------------------------------------

const PAGE = "<!doctype html><title>héllo</title><p>日本語 ✓ ünï</p>";
const PAGE_BYTES = bytesOf(PAGE);
const PREFIX = (site: string): string => `<!doctype html><script src="${site}/_/rt.js"></script>`;

const sql = (server: Running, text: string, params: ReadonlyArray<string | number>) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(server.dir, "data", "pressbed.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(text).run(...params);
    db.close();
  });

/** Commit a site with the given files, mark it as an artifact of `type`, return its draft id. */
const artifact = (
  server: Running,
  type: string,
  files: Readonly<Record<string, Uint8Array>> = { "index.html": PAGE_BYTES },
) =>
  Effect.gen(function* () {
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
        title: "CSP demo",
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* sql(server, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", [type, id]);
    return id;
  });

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

/** Commit an artifact and open its Shell: the lease token and the site origin. */
const lease = (server: Running, type: string, files?: Readonly<Record<string, Uint8Array>>) =>
  Effect.gen(function* () {
    const id = yield* artifact(server, type, files);
    const cookie = yield* signIn(server);
    const res = yield* send(server, `/f/${id}`, {
      accept: "text/html",
      token: null,
      headers: { Cookie: cookie },
    });
    const src = /<iframe[^>]*\ssrc="([^"]+)"/u.exec(res.text)?.[1];
    assert.isDefined(src, res.text.slice(0, 300));
    const url = new URL(String(src).replaceAll("&amp;", "&"));
    return {
      id,
      token: url.pathname.split("/")[2] ?? "",
      origin: url.origin,
      shellCsp: res.headers["content-security-policy"] ?? "",
    };
  });

const siteGet = (
  server: Running,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) => send(server, path, { site: true, token: null, accept: "*/*", headers, method });

/** The headers every `/c/` and `/_/` reply carries. */
const assertCommon = (res: Res, label: string, frame: boolean): void => {
  assert.strictEqual(res.headers["access-control-allow-origin"], "*", label);
  assert.strictEqual(res.headers["cross-origin-resource-policy"], "cross-origin", label);
  assert.strictEqual(res.headers["referrer-policy"], "no-referrer", label);
  assert.strictEqual(res.headers["x-content-type-options"], "nosniff", label);
  assert.isUndefined(res.headers["set-cookie"], label);
  assert.isUndefined(res.headers["x-frame-options"], label);
  if (frame) {
    assert.strictEqual(res.headers["cache-control"], "private, no-store", label);
  }
};

describe("artifact serving over HTTP", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("T-HTTP", (it) => {
    it.effect("sends the exact policy of the artifact class on every file", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = yield* lease(server, "page");
        const res = yield* siteGet(server, `/c/${page.token}/index.html`);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(
          res.headers["content-security-policy"],
          artifactCsp({
            shell: `http://127.0.0.1:${server.port}`,
            site: page.origin,
            token: page.token,
            artifactType: "page",
            mode: "full",
          }),
        );
        assertCommon(res, "page", true);
        assert.include(res.headers["content-type"] ?? "", "text/html");

        const project = yield* lease(server, "project");
        const inert = yield* siteGet(server, `/c/${project.token}/index.html`);
        assert.strictEqual(
          inert.headers["content-security-policy"],
          `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors http://127.0.0.1:${server.port}`,
        );
        assertCommon(inert, "project", true);
      }),
    );

    it.effect(
      "serves project/* of a typed artifact inert: lockdown policy, no runtime prefix",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const user = "<!doctype html><script>fetch('/c/x/')</script><p>user html</p>";
          const files = {
            "index.html": PAGE_BYTES,
            "project/doc.html": bytesOf(user),
            "project/sub/deep.html": bytesOf(user),
            "projectile.html": bytesOf(user),
          };
          for (const type of ["doc", "design"]) {
            const art = yield* lease(server, type, files);
            const lockdown = `sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors http://127.0.0.1:${server.port}`;
            for (const dest of ["iframe", "document"]) {
              for (const file of ["project/doc.html", "project/sub/deep.html"]) {
                const res = yield* siteGet(server, `/c/${art.token}/${file}`, {
                  "Sec-Fetch-Dest": dest,
                });
                const label = `${type} ${file} ${dest}`;
                assert.strictEqual(res.status, 200, label);
                assert.strictEqual(res.headers["content-security-policy"], lockdown, label);
                assert.strictEqual(res.text, user, label);
                assert.notInclude(res.text, "rt.js", label);
                assert.strictEqual(
                  res.headers["content-length"],
                  String(bytesOf(user).length),
                  label,
                );
                assertCommon(res, label, true);
              }
            }
            // The entry file of the same artifact still runs under the typed policy with the runtime.
            const entry = yield* siteGet(server, `/c/${art.token}/index.html`, {
              "Sec-Fetch-Dest": "iframe",
            });
            assert.notStrictEqual(entry.headers["content-security-policy"], lockdown, type);
            assert.isTrue(entry.text.startsWith(PREFIX(art.origin)), type);
            // A neighbour whose name only starts with "project" is not user content.
            const near = yield* siteGet(server, `/c/${art.token}/projectile.html`, {
              "Sec-Fetch-Dest": "iframe",
            });
            assert.notStrictEqual(near.headers["content-security-policy"], lockdown, type);
            assert.isTrue(near.text.startsWith(PREFIX(art.origin)), type);
          }
        }),
    );

    it.effect("T-CSP-MODE: the site is the sandbox, in opaque and separate-host mode alike", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = yield* lease(server, "page");
        const res = yield* siteGet(server, `/c/${page.token}/index.html`);
        const csp = res.headers["content-security-policy"] ?? "";
        assert.isTrue(csp.startsWith("sandbox allow-scripts"));
        assert.notInclude(csp, "allow-same-origin");
        assert.notStrictEqual(csp, SITE_SANDBOX_CSP);
        // The Shell may frame the site; the site's own origin is not the shell's origin.
        assert.notStrictEqual(page.origin, `http://127.0.0.1:${server.port}`);
        assert.include(page.shellCsp, `frame-src ${page.origin}`);
      }),
    );

    it.effect("frames a page with the runtime prefix and counts its bytes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = yield* lease(server, "page");
        const path = `/c/${page.token}/index.html`;
        const prefix = PREFIX(page.origin);
        const expected = prefix + PAGE;
        const length = bytesOf(expected).length;
        assert.isAbove(length, expected.length, "the page holds multi-byte characters");

        for (const dest of ["iframe", "document"]) {
          const res = yield* siteGet(server, path, { "Sec-Fetch-Dest": dest });
          assert.strictEqual(res.status, 200, dest);
          assert.strictEqual(res.text, expected, dest);
          assert.strictEqual(res.headers["content-length"], String(length), dest);
          assert.include(res.headers["vary"] ?? "", "Sec-Fetch-Dest");
          assert.isUndefined(res.headers["accept-ranges"]);
        }
        const head = yield* siteGet(server, path, { "Sec-Fetch-Dest": "iframe" }, "HEAD");
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["content-length"], String(length));
        assert.strictEqual(head.text, "");

        const plain = yield* siteGet(server, path);
        assert.strictEqual(plain.text, PAGE);
        assert.strictEqual(plain.headers["content-length"], String(PAGE_BYTES.length));
        assert.strictEqual(plain.headers["accept-ranges"], "bytes");
        assert.include(plain.headers["vary"] ?? "", "Sec-Fetch-Dest");
        const fetched = yield* siteGet(server, path, { "Sec-Fetch-Dest": "empty" });
        assert.strictEqual(fetched.text, PAGE, "a fetch() reads the file unchanged");
      }),
    );

    it.effect("ignores Range on a framed page and honors it on the plain bytes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = yield* lease(server, "page");
        const path = `/c/${page.token}/index.html`;
        const framed = yield* siteGet(server, path, {
          "Sec-Fetch-Dest": "iframe",
          Range: "bytes=0-9",
        });
        assert.strictEqual(framed.status, 200);
        assert.strictEqual(framed.text, PREFIX(page.origin) + PAGE);
        assert.isUndefined(framed.headers["content-range"]);
        const slice = yield* siteGet(server, path, { Range: "bytes=0-9" });
        assert.strictEqual(slice.status, 206);
        assert.strictEqual(slice.headers["content-length"], "10");
        assert.strictEqual(slice.headers["content-range"], `bytes 0-9/${PAGE_BYTES.length}`);
      }),
    );

    it.effect("gives the framed page its own ETag and answers 304 per variant", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = yield* lease(server, "page");
        const path = `/c/${page.token}/index.html`;
        const plain = yield* siteGet(server, path);
        const framed = yield* siteGet(server, path, { "Sec-Fetch-Dest": "iframe" });
        const plainTag = plain.headers["etag"] ?? "";
        const framedTag = framed.headers["etag"] ?? "";
        assert.strictEqual(plainTag, `"${sha256(PAGE_BYTES)}"`);
        assert.strictEqual(
          framedTag,
          `"${sha256(bytesOf(`${PREFIX(page.origin)}\n${sha256(PAGE_BYTES)}`))}"`,
        );
        assert.notStrictEqual(plainTag, framedTag);

        const same = yield* siteGet(server, path, {
          "Sec-Fetch-Dest": "iframe",
          "If-None-Match": framedTag,
        });
        assert.strictEqual(same.status, 304);
        assert.strictEqual(same.text, "");
        assertCommon(same, "304", true);
        const crossed = yield* siteGet(server, path, {
          "Sec-Fetch-Dest": "iframe",
          "If-None-Match": plainTag,
        });
        assert.strictEqual(crossed.status, 200, "the plain tag does not match the framed variant");
        assert.strictEqual(
          (yield* siteGet(server, path, { "If-None-Match": plainTag })).status,
          304,
        );
      }),
    );

    it.effect("never frames a project, and serves non-HTML files as they are", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const css = bytesOf("body{color:#123}");
        const page = yield* lease(server, "page", {
          "index.html": PAGE_BYTES,
          "a/site.css": css,
        });
        const style = yield* siteGet(server, `/c/${page.token}/a/site.css`, {
          "Sec-Fetch-Dest": "iframe",
        });
        assert.strictEqual(style.status, 200);
        assert.strictEqual(style.text, "body{color:#123}");
        assert.include(style.headers["content-type"] ?? "", "text/css");
        assert.isUndefined(style.headers["vary"]);

        const project = yield* lease(server, "project");
        const inert = yield* siteGet(server, `/c/${project.token}/index.html`, {
          "Sec-Fetch-Dest": "iframe",
        });
        assert.strictEqual(inert.text, PAGE);
      }),
    );

    it.effect("keeps the common headers on 404, 405, 302 and OPTIONS", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const page = yield* lease(server, "page");
        const base = `/c/${page.token}`;

        const missing = yield* siteGet(server, `${base}/nope.html`);
        assert.strictEqual(missing.status, 404);
        assertCommon(missing, "missing file", true);
        const bad = yield* siteGet(server, "/c/bogus/index.html");
        assert.strictEqual(bad.status, 404);
        assertCommon(bad, "bad token", true);
        const climb = yield* siteGet(server, `${base}/%2e%2e/x`);
        assert.strictEqual(climb.status, 404);
        const slashes = yield* siteGet(server, `${base}/a%5Cb`);
        assert.strictEqual(slashes.status, 404);

        for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
          const res = yield* siteGet(server, `${base}/index.html`, {}, method);
          assert.strictEqual(res.status, 405, method);
          assert.strictEqual(res.headers["allow"], "GET, HEAD, OPTIONS");
          assertCommon(res, method, true);
        }

        const bare = yield* siteGet(server, base);
        assert.strictEqual(bare.status, 302);
        assert.strictEqual(bare.headers["location"], `${base}/`);
        assertCommon(bare, "redirect", true);

        const preflight = yield* siteGet(
          server,
          `${base}/index.html`,
          { Origin: "null", "Access-Control-Request-Method": "GET" },
          "OPTIONS",
        );
        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(preflight.headers["access-control-allow-methods"], "GET, HEAD, OPTIONS");
        assertCommon(preflight, "preflight", true);
        const refused = yield* siteGet(
          server,
          "/c/bogus/index.html",
          { Origin: "null" },
          "OPTIONS",
        );
        assert.strictEqual(refused.status, 404);
        assert.strictEqual(refused.headers["access-control-allow-origin"], "*");
      }),
    );

    it.effect("serves the runtime files under /_/ without a lease", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        for (const [name, type] of [
          ["rt.js", "text/javascript"],
          ["shot.js", "text/javascript"],
          ["kit.css", "text/css"],
          ["hanken.woff2", "font/woff2"],
        ] as const) {
          const res = yield* siteGet(server, `/_/${name}`);
          assert.strictEqual(res.status, 200, name);
          assert.include(res.headers["content-type"] ?? "", type, name);
          assertCommon(res, name, false);
          assert.isAbove(Number(res.headers["content-length"]), 0, name);
          const tag = res.headers["etag"] ?? "";
          assert.isAbove(tag.length, 2, name);
          const again = yield* siteGet(server, `/_/${name}`, { "If-None-Match": tag });
          assert.strictEqual(again.status, 304, name);
          const head = yield* siteGet(server, `/_/${name}`, {}, "HEAD");
          assert.strictEqual(head.status, 200);
          assert.strictEqual(head.headers["content-length"], res.headers["content-length"]);
        }
        // The shell script and anything off the list never leave the server.
        for (const path of [
          "/_/artifact.js",
          "/_/nope.js",
          "/_/",
          "/_/lib/",
          "/_/lib/..%2frt.js",
          "/_/%2e%2e/rt.js",
          "/_/lib/a/b.js",
          "/_/types/doc.js",
        ]) {
          const res = yield* siteGet(server, path);
          assert.strictEqual(res.status, 404, path);
          assertCommon(res, path, false);
        }
        const post = yield* siteGet(server, "/_/rt.js", {}, "POST");
        assert.strictEqual(post.status, 405);
        assert.strictEqual(post.headers["allow"], "GET, HEAD, OPTIONS");
        const options = yield* siteGet(server, "/_/rt.js", { Origin: "null" }, "OPTIONS");
        assert.strictEqual(options.status, 204);
        assertCommon(options, "assets preflight", false);
      }),
    );

    it.effect("never lets a runtime reply set a cookie or a frame header", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const res = yield* siteGet(server, "/_/rt.js", { Cookie: "pressbed_session=abc" });
        assert.strictEqual(res.status, 200);
        assert.isUndefined(res.headers["set-cookie"]);
        assert.isUndefined(res.headers["x-frame-options"]);
        assert.isUndefined(res.headers["content-security-policy"]);
      }),
    );
  });
});
