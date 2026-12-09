import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import { generateEd25519KeyPair, sha256Hex } from "../src/crypto.ts";
import { shellHeaderCsp, shellScriptSha256 } from "../src/decryptor-shell.ts";
import { preparePublicPages } from "../src/html-prep.ts";
import type { PreparedDoc } from "../src/html-prep.ts";
import { deploySandbox } from "../src/ops.ts";
import { buildPublicBundle, verifyPublicBundle } from "../src/public-bundle.ts";
import {
  SANDBOX_RUNNER_PATH,
  SANDBOX_RUNNER_ROUTE,
  buildPublicSandboxWrapper,
  buildSandboxHeaders,
  buildSandboxRunnerHtml,
  buildSandboxSite,
  publicHeaderCsp,
  publicWrapperScript,
  publicWrapperScriptSha256,
  sandboxRunnerCsp,
} from "../src/sandbox-runner.ts";
import { allowedParentOrigins, canonicalRedirectHost, redirectAliasHosts } from "../src/schema.ts";
import type { PublicConfig } from "../src/schema.ts";
import { buildHeaders, shellPolicyOf } from "../src/site-builder.ts";
import { FakePages } from "./fake-pages.ts";

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];

const elementsOf = (node: Node, out: Element[] = []): Element[] => {
  if ("tagName" in node) out.push(node);
  const own = "childNodes" in node ? node.childNodes : [];
  const content = "content" in node ? node.content.childNodes : [];
  for (const child of [...content, ...own]) elementsOf(child, out);
  return out;
};

const textOf = (element: Element | undefined): string =>
  (element?.childNodes ?? []).map((child) => ("value" in child ? child.value : "")).join("");

const page = (body: string, head = ""): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Interactive</title>${head}</head><body>${body}</body></html>`;

const doc = (pages: Record<string, string>, entry = "index.html"): PreparedDoc => ({
  entry,
  pages,
  externalLinks: [],
  title: "Interactive",
});

const sandboxConfig = (publicKeys: PublicConfig["publicKeys"]): PublicConfig => ({
  hosts: { s: "share.example.test", share: "share.example.test" },
  aliasHosts: ["s.example.test"],
  sandboxOrigin: "https://pressbed-sandbox.pages.dev",
  publicKeys,
});

describe("cross-origin sandbox runner", () => {
  it("locks sandbox _headers to opaque origin, zero egress, and explicit frame-ancestors", () => {
    const origins = ["https://s.example.test", "https://share.example.test"];
    const csp = sandboxRunnerCsp(origins);
    expect(csp).toContain("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("worker-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("frame-ancestors https://s.example.test https://share.example.test");
    expect(csp).not.toContain("unsafe-eval");

    const headers = buildSandboxHeaders(origins);
    expect(headers).toContain("Content-Security-Policy: sandbox; default-src 'none'");
    expect(headers).toContain(`/${SANDBOX_RUNNER_ROUTE}`);
    expect(headers).toContain(`/${SANDBOX_RUNNER_PATH}`);
    expect(headers).toContain(`Content-Security-Policy: ${csp}`);

    const site = buildSandboxSite(origins);
    expect(site.get("robots.txt")).toBe("User-agent: *\nDisallow: /\n");
    expect(site.has(SANDBOX_RUNNER_PATH)).toBe(true);
    const runner = buildSandboxRunnerHtml(origins);
    expect(runner).toContain("https://share.example.test");
    expect(runner).toContain("https://s.example.test");
  });

  it("preserves validated inline scripts and rewrites links for sandboxed Mode 2 pages", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bar = '<tailplan-bar class="pb">private</tailplan-bar>';
        const res = yield* preparePublicPages(
          doc({
            "index.html": page(
              `${bar}<button id="b" onclick="go()">Go</button><a href="page2.html">Next</a><a href="https://ext.example.test/doc">Ref</a><script>function go(){}</script>`,
            ),
            "page2.html": page("<p>Static sibling</p>"),
          }),
          { preserveScripts: true },
        );
        expect(res.scriptedPages.has("index.html")).toBe(true);
        expect(res.scriptedPages.has("page2.html")).toBe(false);
        expect(res.allowedNavs["index.html"]).toEqual(["page2"]);
        const index = res.pages["index.html"] ?? "";
        expect(index).not.toContain("tailplan-bar");
        expect(index).toContain("<script>function go(){}</script>");
        expect(index).toContain('onclick="go()"');
        expect(index).toContain('href="page2" data-pb-nav="page2"');
        expect(index).toContain(
          '<a href="https://ext.example.test/doc" target="_blank" rel="noopener noreferrer">Ref</a>',
        );
        // Static page2 gets no sandbox-specific nav/target rewrites.
        expect(res.pages["page2.html"]).not.toContain("data-pb-nav");
      }),
    ));

  it.effect(
    "wraps scripted Mode 2 pages in a hash-pinned shell while keeping static pages script-free",
    () =>
      Effect.gen(function* () {
        const pair = yield* generateEd25519KeyPair("k1");
        const config = sandboxConfig([{ kid: pair.kid, publicKey: pair.publicKey }]);
        const bundle = yield* buildPublicBundle({
          doc: doc({
            "index.html": page(
              '<button id="btn">0</button><a href="about.html">About</a><script>document.getElementById("btn").textContent="1";</script>',
              '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#FAF7F2"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151412">',
            ),
            "about.html": page("<p>Static page</p>"),
          }),
          slug: "interactive-demo",
          shareId: "abcdefghijklmnopqrstuv",
          host: config.hosts.share,
          publishedAt: "2026-12-08T00:00:00.000Z",
          expiresAt: null,
          signer: { kid: pair.kid, privateKeyPem: pair.privateKeyPem },
          config,
        });

        // Ed25519 manifest signature verifies over the wrapped bundle bytes.
        const manifest = yield* verifyPublicBundle(bundle.files, config.publicKeys);
        expect(manifest.slug).toBe("interactive-demo");

        const indexHtml = String(bundle.files["index.html"] ?? "");
        expect(indexHtml).toContain('property="og:title"');
        expect(indexHtml).toContain('content="#FAF7F2"');
        expect(indexHtml).toContain('content="#151412"');
        expect(indexHtml).toContain('<div id="pb-edge" aria-hidden="true"></div>');
        expect(indexHtml).toContain(
          "#pb-edge{position:fixed;top:0;left:0;right:0;height:calc(6px + var(--pb-safe-top));background:var(--pb-bg);pointer-events:none;z-index:1}",
        );
        expect(indexHtml).toContain(
          "@media(display-mode:standalone){:root{--pb-safe-top:env(safe-area-inset-top,0px)}}",
        );
        expect(indexHtml).toContain(
          'sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"',
        );
        expect(indexHtml).not.toContain("allow-same-origin");

        // Only one executable script exists on the wrapper shell, and its SHA-256 matches `_headers`.
        const scripts = elementsOf(parse(indexHtml)).filter((el) => el.tagName === "script");
        const execScripts = scripts.filter(
          (el) => !el.attrs.some((a) => a.name === "type" && a.value === "application/json"),
        );
        expect(execScripts.length).toBe(1);
        expect(textOf(execScripts[0])).toBe(publicWrapperScript());
        expect(Buffer.from(sha256Hex(textOf(execScripts[0])), "hex").toString("base64")).toBe(
          publicWrapperScriptSha256(),
        );

        // Static sibling stays direct HTML with a meta CSP that blocks all scripts and frames.
        const aboutHtml = String(bundle.files["about.html"] ?? "");
        expect(aboutHtml).toContain(
          "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'none'; frame-src 'none'\">",
        );
        expect(aboutHtml).not.toContain('id="pb-sandbox"');

        // `_headers` pins the wrapper script hash on `/p/*` and shell script hash on `/s/*` with no unsafe-inline.
        // Changing `aliasHosts` must keep previously published Mode 2 bundles valid under `/p/*`.
        const headers = buildHeaders(config);
        const laterConfig: PublicConfig = {
          ...config,
          aliasHosts: ["s.example.test", "old.example.test"],
        };
        expect(publicHeaderCsp(laterConfig)).toBe(publicHeaderCsp(config));
        expect(headers).toContain(`Content-Security-Policy: ${publicHeaderCsp(config)}`);
        expect(headers).toContain(`script-src 'sha256-${publicWrapperScriptSha256()}'`);
        expect(headers).toContain("frame-src https://pressbed-sandbox.pages.dev");
        expect(headers).not.toMatch(/script-src[^;\n]*'unsafe-inline'/u);
        expect(headers).toContain(
          `Content-Security-Policy: ${shellHeaderCsp(config.publicKeys, shellPolicyOf(config))}`,
        );
        expect(headers).toContain(
          `script-src 'sha256-${shellScriptSha256(config.publicKeys, shellPolicyOf(config))}'`,
        );
      }),
  );

  it("derives allowed parent origins and canonical redirect host from aliasHosts", () => {
    const config = sandboxConfig([]);
    expect(allowedParentOrigins(config)).toEqual([
      "https://s.example.test",
      "https://share.example.test",
    ]);
    expect(redirectAliasHosts(config)).toEqual(["s.example.test"]);
    expect(canonicalRedirectHost(config)).toBe("share.example.test");
  });

  it("applies a single media-less theme-color to both light and dark wrapper backgrounds", () => {
    const wrapped = buildPublicSandboxWrapper({
      title: "Dark Only",
      html: page("<script>1</script>", '<meta name="theme-color" content="#0D1117">'),
      navs: [],
      config: sandboxConfig([]),
    });
    expect(wrapped).toContain("--pb-bg:#0D1117");
    expect(wrapped).toContain("@media(prefers-color-scheme:dark){:root{--pb-bg:#0D1117}}");
    expect(wrapped).toContain('<div id="pb-edge" aria-hidden="true"></div>');
  });

  it.effect("deploySandbox creates a missing Pages project and deploys the stateless runner", () =>
    Effect.gen(function* () {
      const fake = new FakePages();
      const config = sandboxConfig([]);
      const ops = {
        config,
        stateDir: mkdtempSync(join(tmpdir(), "pb-sandbox-ops-")),
        target: {
          accountId: "acct",
          project: "proj",
          token: "tok",
          apiBase: "https://api.test/client/v4",
        },
        now: () => new Date("2026-12-08T00:00:00.000Z"),
        pages: { pollMs: 1, maxPolls: 5 },
      };
      const first = yield* deploySandbox(ops, "pressbed-sandbox").pipe(
        Effect.provideService(
          (yield* Effect.promise(() => import("effect/http"))).HttpClient.HttpClient,
          fake.client,
        ),
      );
      expect(first.created).toBe(true);
      expect(first.origin).toBe("https://pressbed-sandbox.pages.dev");
      expect(first.runnerUrl).toBe("https://pressbed-sandbox.pages.dev/v1/sandbox");
      expect(fake.latest(SANDBOX_RUNNER_PATH)).toContain("pb-sandbox-ready");
      const headersText = yield* Effect.promise(
        () => fake.headersFile?.text() ?? Promise.resolve(""),
      );
      expect(headersText).toContain(
        "frame-ancestors https://s.example.test https://share.example.test",
      );

      // Idempotent second deploy sees the existing project.
      const second = yield* deploySandbox(ops, "pressbed-sandbox").pipe(
        Effect.provideService(
          (yield* Effect.promise(() => import("effect/http"))).HttpClient.HttpClient,
          fake.client,
        ),
      );
      expect(second.created).toBe(false);
    }),
  );
});
