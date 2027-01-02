import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { chromeBarHtml } from "@pressbed/core/html-rewriters";
import { validateHtmlDetailed } from "@pressbed/core/html-validator";
import { decryptEnvelope, generateEd25519KeyPair, generateShareId } from "../src/crypto.ts";
import { prepareSources } from "../src/html-prep.ts";
import type { PreparedDoc } from "../src/html-prep.ts";
import { sealDocument } from "../src/ops.ts";
import { buildPublicBundle } from "../src/public-bundle.ts";
import { DEFAULT_RULES } from "../src/scanner.ts";

const longHtml = (extra = ""): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Annual Report</title></head><body>${extra}<main><h1>Annual Report</h1><h2>Executive Summary</h2><p>First section.</p><h3>Key Findings</h3><p>Details.</p><section id="outlook"><h2>Outlook</h2><p>Next year.</p></section></main></body></html>`;

describe("public share persistent TOC", () => {
  it.effect("injects zero-JS TOC into Mode 2 static public shares and strips private bar", () =>
    Effect.gen(function* () {
      const keys = yield* generateEd25519KeyPair("pub-toc-1");
      const bar = chromeBarHtml({
        base: "https://private.example.test",
        manage: true,
        draftId: "d1",
        title: "Internal",
        version: 2,
        returnPath: "/d/d1",
        shareUrl: "https://private.example.test/d/d1/share",
        element: "pressbed-bar",
      });
      const doc: PreparedDoc = {
        entry: "index.html",
        pages: { "index.html": longHtml(bar) },
        externalLinks: [],
        title: "Annual Report",
      };
      const bundle = yield* buildPublicBundle({
        doc,
        slug: "annual-report",
        shareId: generateShareId(),
        host: "share.example.test",
        publishedAt: "2027-01-01T00:00:00.000Z",
        expiresAt: null,
        signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
      });
      const html = String(bundle.files["index.html"]);
      expect(html).not.toContain("pressbed-bar");
      expect(html).not.toContain("private.example.test");
      expect(html).toContain("<pressbed-toc>");
      expect(html).toContain('shadowrootmode="open"');
      expect(html).toContain('popovertarget="tp-toc-pop"');
      expect(html).toContain('<h2 id="executive-summary">Executive Summary</h2>');
      expect(html).toContain('<h3 id="key-findings">Key Findings</h3>');
      expect(html).toContain('href="#outlook"');
      expect(html).not.toContain("<script");
      const verdict = validateHtmlDetailed(html);
      expect(verdict.ok).toBe(true);
      expect(verdict.hasScripts).toBe(false);
    }),
  );

  it.effect("injects progressive TOC script inside sandboxed Mode 2 scripted shares", () =>
    Effect.gen(function* () {
      const keys = yield* generateEd25519KeyPair("pub-toc-2");
      const doc: PreparedDoc = {
        entry: "index.html",
        pages: {
          "index.html": longHtml("<script>document.title='Interactive';</script>"),
        },
        externalLinks: [],
        title: "Interactive Report",
      };
      const bundle = yield* buildPublicBundle({
        doc,
        slug: "interactive-report",
        shareId: generateShareId(),
        host: "share.example.test",
        publishedAt: "2027-01-01T00:00:00.000Z",
        expiresAt: null,
        signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
        config: {
          hosts: { s: "s.example.test", share: "share.example.test" },
          sandboxOrigin: "https://pressbed-sandbox.pages.dev",
          publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }],
        },
      });
      const wrapper = String(bundle.files["index.html"]);
      expect(wrapper).toContain('id="pb-sandbox"');
      expect(wrapper).toContain("pressbed-toc");
      expect(wrapper).toContain("data-pb-toc");
    }),
  );

  it.effect("injects zero-JS TOC into Mode 1 E2EE shares with about:srcdoc fragment anchors", () =>
    Effect.gen(function* () {
      const keys = yield* generateEd25519KeyPair("e2ee-toc-1");
      const prepared = yield* prepareSources([
        {
          path: "report.md",
          content: "# Encrypted Report\n\n## Alpha\n\nBody.\n\n## Beta\n\nMore.",
        },
      ]);
      const sealed = yield* sealDocument(
        {
          doc: prepared,
          ttl: "7d",
          signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
          rules: DEFAULT_RULES,
        },
        new Date("2027-01-01T00:00:00.000Z"),
      );
      const opened = yield* decryptEnvelope({
        envelope: sealed.envelope,
        docKey: sealed.key,
        publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }],
        now: new Date("2027-01-01T01:00:00.000Z"),
      });
      const page = opened.pages["report.html"] ?? "";
      expect(page).toContain("<pressbed-toc>");
      expect(page).toContain('href="about:srcdoc#alpha"');
      expect(page).toContain('href="about:srcdoc#beta"');
      expect(page).not.toContain("<script");
    }),
  );
});
