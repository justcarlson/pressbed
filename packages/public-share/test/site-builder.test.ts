import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInThisContext } from "node:vm";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import {
  encryptEnvelope,
  generateDocKey,
  generateEd25519KeyPair,
  generateShareId,
  sha256Hex,
} from "../src/crypto.ts";
import { shellHeaderCsp, shellScriptSha256 } from "../src/decryptor-shell.ts";
import {
  REVOKED_HTML,
  REVOKED_JSON,
  REVOKED_PNG,
  buildHeaders,
  e2eePagePath,
  planSite,
  writeSite,
} from "../src/site-builder.ts";
import type { SiteInputs } from "../src/site-builder.ts";
import type { ArchivePayloadV1, LedgerEntry, PublicConfig } from "../src/schema.ts";

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];

const archive: ArchivePayloadV1 = {
  format: "pb-archive-v1",
  entry: "index.html",
  pages: { "index.html": "<!doctype html><title>Site test</title><p>hello</p>" },
  externalLinks: [],
};

const parseJson = (source: string): unknown => Reflect.apply(JSON.parse, JSON, [source]);

const text = (value: string | Uint8Array | undefined): string =>
  typeof value === "string" ? value : new TextDecoder().decode(value ?? new Uint8Array());

const elementsOf = (node: Node, out: Element[] = []): Element[] => {
  if ("tagName" in node) out.push(node);
  const own = "childNodes" in node ? node.childNodes : [];
  const content = "content" in node ? node.content.childNodes : [];
  for (const child of [...content, ...own]) elementsOf(child, out);
  return out;
};

/** The one executable script and the envelope block of a built shell page. */
const partsOf = (html: string): { readonly script: string; readonly envelope: string } => {
  const all = elementsOf(parse(html));
  const content = (element: Element | undefined): string =>
    (element?.childNodes ?? []).map((child) => ("value" in child ? child.value : "")).join("");
  const isJson = (element: Element): boolean =>
    element.attrs.some((a) => a.name === "type" && a.value === "application/json");
  return {
    script: content(all.find((element) => element.tagName === "script" && !isJson(element))),
    envelope: content(all.find((element) => element.tagName === "script" && isJson(element))),
  };
};

const made = Effect.gen(function* () {
  const first = yield* generateEd25519KeyPair("site-1");
  const second = yield* generateEd25519KeyPair("site-2");
  const docKey = generateDocKey();
  const shareId = generateShareId();
  const envelope = yield* encryptEnvelope({
    archive,
    shareId,
    docKey,
    pad: false,
    expiresAt: null,
    publishedAt: "2026-12-01T00:00:00.000Z",
    signer: { kid: first.kid, privateKeyPem: first.privateKeyPem },
  });
  return { first, second, docKey, shareId, envelope };
});

const entry = (
  overrides: Partial<LedgerEntry> & Pick<LedgerEntry, "shareId" | "mode" | "status">,
): LedgerEntry => ({
  canonicalPath: "",
  manifestPaths: [],
  version: 1,
  publishedAt: "2026-12-01T00:00:00.000Z",
  expiresAt: null,
  deploymentIds: [],
  manifestSha256: "0".repeat(64),
  kid: "site-1",
  ...overrides,
});

const configWith = (keys: ReadonlyArray<{ kid: string; publicKey: string }>): PublicConfig => ({
  hosts: { s: "s.example.test", share: "share.example.test" },
  publicKeys: keys,
});

const MODE2_PATHS = (slug: string): ReadonlyArray<string> => [
  `p/${slug}/index.html`,
  `p/${slug}/page2.html`,
  `p/${slug}/preview.png`,
  `p/${slug}/manifest.sig.json`,
];

describe("site builder", () => {
  it.effect(
    "(a) a key rotation re-wraps a live share and the share still opens under the new hash",
    () =>
      Effect.gen(function* () {
        const { first, second, docKey, shareId, envelope } = yield* made;
        const ledger = {
          version: 1 as const,
          entries: [entry({ shareId, mode: "e2ee", status: "active" })],
        };
        const base = { ledger, envelopes: { [shareId]: envelope }, publicBundles: {} };
        const before = yield* planSite({
          ...base,
          config: configWith([{ kid: first.kid, publicKey: first.publicKey }]),
        });
        const rotatedConfig = configWith([
          { kid: first.kid, publicKey: first.publicKey },
          { kid: second.kid, publicKey: second.publicKey },
        ]);
        const after = yield* planSite({ ...base, config: rotatedConfig });

        const pageBefore = text(before.get(e2eePagePath(shareId)));
        const pageAfter = text(after.get(e2eePagePath(shareId)));
        expect(pageAfter).not.toBe(pageBefore);
        // The envelope bytes and its signature are untouched.
        expect(partsOf(pageAfter).envelope).toBe(partsOf(pageBefore).envelope);
        expect(parseJson(partsOf(pageAfter).envelope)).toEqual(envelope);

        // The header pins the new script.
        const script = partsOf(pageAfter).script;
        expect(shellScriptSha256(rotatedConfig.publicKeys)).toBe(
          Buffer.from(sha256Hex(script), "hex").toString("base64"),
        );
        expect(text(after.get("_headers"))).toContain(
          `'sha256-${shellScriptSha256(rotatedConfig.publicKeys)}'`,
        );
        expect(text(after.get("_headers"))).not.toContain(
          `'sha256-${shellScriptSha256([{ kid: first.kid, publicKey: first.publicKey }])}'`,
        );

        // The re-wrapped page opens with the key ring baked into its own script.
        runInThisContext(script);
        const core = Reflect.get(globalThis, "__pbCore") as {
          openEnvelope: (input: { envelope: unknown; k: string }) => Promise<unknown>;
        };
        expect(yield* Effect.promise(() => core.openEnvelope({ envelope, k: docKey }))).toEqual(
          archive,
        );
      }),
  );

  it.effect("(a) a share signed by a key that left the ring no longer verifies", () =>
    Effect.gen(function* () {
      const { second, docKey, shareId, envelope } = yield* made;
      const config = configWith([{ kid: second.kid, publicKey: second.publicKey }]);
      const plan = yield* planSite({
        config,
        ledger: { version: 1, entries: [entry({ shareId, mode: "e2ee", status: "active" })] },
        envelopes: { [shareId]: envelope },
        publicBundles: {},
      });
      runInThisContext(partsOf(text(plan.get(e2eePagePath(shareId)))).script);
      const core = Reflect.get(globalThis, "__pbCore") as {
        openEnvelope: (input: { envelope: unknown; k: string }) => Promise<unknown>;
      };
      const reason = yield* Effect.promise(() =>
        core.openEnvelope({ envelope, k: docKey }).then(
          () => "opened",
          (error: unknown) => String(Reflect.get(Object(error), "pbReason")),
        ),
      );
      expect(reason).toBe("tampered");
    }),
  );

  it.effect(
    "(b) revoking and tombstoned shares get a tombstone for every path, even deep Mode 2 pages",
    () =>
      Effect.gen(function* () {
        const { first, shareId, envelope } = yield* made;
        const config = configWith([{ kid: first.kid, publicKey: first.publicKey }]);
        const revokedId = generateShareId();
        const deepPaths = [
          ...MODE2_PATHS("old-notes"),
          "p/old-notes/guide/deep/page3.html",
          "p/old-notes/data.json",
        ];
        const inputs: SiteInputs = {
          config,
          ledger: {
            version: 1,
            entries: [
              entry({ shareId, mode: "e2ee", status: "active" }),
              entry({
                shareId: revokedId,
                mode: "e2ee",
                status: "revoking",
                manifestPaths: [e2eePagePath(revokedId)],
              }),
              entry({
                shareId: generateShareId(),
                mode: "public",
                slug: "old-notes",
                status: "tombstoned",
                manifestPaths: deepPaths,
              }),
            ],
          },
          envelopes: { [shareId]: envelope },
          publicBundles: {},
        };
        const plan = yield* planSite(inputs);
        expect(plan.get(e2eePagePath(revokedId))).toBe(REVOKED_HTML);
        for (const path of deepPaths) {
          const expected = path.endsWith(".png")
            ? REVOKED_PNG
            : path.endsWith(".json")
              ? REVOKED_JSON
              : REVOKED_HTML;
          expect(plan.get(path)).toEqual(expected);
        }
        // A tombstone never carries old bytes, a name or a key.
        expect(text(plan.get(e2eePagePath(revokedId)))).not.toContain(revokedId);
      }),
  );

  it.effect("(b) a dropped share leaves nothing behind", () =>
    Effect.gen(function* () {
      const { first } = yield* made;
      const droppedId = generateShareId();
      const plan = yield* planSite({
        config: configWith([{ kid: first.kid, publicKey: first.publicKey }]),
        ledger: {
          version: 1,
          entries: [
            entry({
              shareId: droppedId,
              mode: "e2ee",
              status: "dropped",
              manifestPaths: [e2eePagePath(droppedId)],
            }),
          ],
        },
        envelopes: {},
        publicBundles: {},
      });
      expect(plan.has(e2eePagePath(droppedId))).toBe(false);
    }),
  );

  it.effect("(c) a live Mode 2 bundle survives a rebuild, byte for byte", () =>
    Effect.gen(function* () {
      const { first } = yield* made;
      const config = configWith([{ kid: first.kid, publicKey: first.publicKey }]);
      const bundle = {
        "index.html": '<!doctype html><title>Notes</title><a href="page2">two</a>',
        "page2.html": "<!doctype html><title>Two</title>",
        "preview.png": Uint8Array.from([137, 80, 78, 71, 1, 2, 3]),
        "manifest.sig.json": '{"files":{}}',
      };
      const inputs: SiteInputs = {
        config,
        ledger: {
          version: 1,
          entries: [
            entry({
              shareId: generateShareId(),
              mode: "public",
              slug: "notes",
              status: "active",
              manifestPaths: MODE2_PATHS("notes"),
            }),
          ],
        },
        envelopes: {},
        publicBundles: { notes: bundle },
      };
      const once = yield* planSite(inputs);
      const twice = yield* planSite(inputs);
      for (const [name, bytes] of Object.entries(bundle)) {
        expect(once.get(`p/notes/${name}`)).toEqual(bytes);
        expect(twice.get(`p/notes/${name}`)).toEqual(bytes);
      }
      expect([...twice.keys()].sort()).toEqual([...once.keys()].sort());
    }),
  );

  it.effect("(c) a live share with missing state fails instead of shipping a hole", () =>
    Effect.gen(function* () {
      const { first, shareId } = yield* made;
      const config = configWith([{ kid: first.kid, publicKey: first.publicKey }]);
      const lostEnvelope = yield* Effect.flip(
        planSite({
          config,
          ledger: { version: 1, entries: [entry({ shareId, mode: "e2ee", status: "active" })] },
          envelopes: {},
          publicBundles: {},
        }),
      );
      expect(lostEnvelope.message).toContain(shareId);
      const lostBundle = yield* Effect.flip(
        planSite({
          config,
          ledger: {
            version: 1,
            entries: [entry({ shareId, mode: "public", slug: "gone", status: "active" })],
          },
          envelopes: {},
          publicBundles: {},
        }),
      );
      expect(lostBundle.message).toContain("gone");
    }),
  );

  it.effect("(c) a live share wins a path that a revoked share once owned", () =>
    Effect.gen(function* () {
      const { first } = yield* made;
      const config = configWith([{ kid: first.kid, publicKey: first.publicKey }]);
      const plan = yield* planSite({
        config,
        ledger: {
          version: 1,
          entries: [
            entry({
              shareId: generateShareId(),
              mode: "public",
              slug: "reuse",
              status: "tombstoned",
              manifestPaths: MODE2_PATHS("reuse"),
            }),
            entry({
              shareId: generateShareId(),
              mode: "public",
              slug: "reuse",
              status: "active",
              manifestPaths: MODE2_PATHS("reuse"),
            }),
          ],
        },
        envelopes: {},
        publicBundles: { reuse: { "index.html": "<!doctype html><title>New</title>" } },
      });
      expect(plan.get("p/reuse/index.html")).toBe("<!doctype html><title>New</title>");
      expect(plan.get("p/reuse/page2.html")).toBe(REVOKED_HTML);
    }),
  );

  it.effect("(d) _headers layers the rules in order and puts the pages.dev overrides last", () =>
    Effect.gen(function* () {
      const { first } = yield* made;
      const config = configWith([{ kid: first.kid, publicKey: first.publicKey }]);
      const headers = buildHeaders(config);
      const patterns = headers.split("\n").filter((line) => line !== "" && !line.startsWith(" "));
      expect(patterns).toEqual([
        "/*",
        "/s/*",
        "/p/*",
        "/.well-known/*",
        "https://:project.pages.dev/*",
        "https://:version.:project.pages.dev/*",
      ]);
      expect(headers).toContain(`Content-Security-Policy: ${shellHeaderCsp(config.publicKeys)}`);
      expect(headers).toContain("Cache-Control: no-store");
      expect(headers).toContain("Content-Security-Policy: sandbox; default-src 'none'");
      // Each narrower rule detaches the broad policy before it sets its own.
      const lines = headers.split("\n");
      for (const pattern of ["/s/*", "/p/*", "https://:project.pages.dev/*"]) {
        const at = lines.indexOf(pattern);
        expect(lines[at + 1]).toBe("  ! Content-Security-Policy");
      }
      expect(headers).not.toMatch(/Disallow/u);
      const plan = yield* planSite({
        config,
        ledger: { version: 1, entries: [] },
        envelopes: {},
        publicBundles: {},
      });
      expect(text(plan.get("_headers"))).toBe(headers);
    }),
  );

  it.effect(
    "(e) serves an open robots.txt, a script-free 404 and landing page, and no sitemap",
    () =>
      Effect.gen(function* () {
        const { first, shareId, envelope } = yield* made;
        const config = configWith([{ kid: first.kid, publicKey: first.publicKey }]);
        const plan = yield* planSite({
          config,
          ledger: { version: 1, entries: [entry({ shareId, mode: "e2ee", status: "active" })] },
          envelopes: { [shareId]: envelope },
          publicBundles: {},
        });
        expect(plan.get("robots.txt")).toBe("User-agent: *\nAllow: /\n");
        expect(plan.has("sitemap.xml")).toBe(false);
        for (const page of ["404.html", "index.html"]) {
          const html = text(plan.get(page));
          expect(html).not.toMatch(/<script/iu);
          expect(html).not.toMatch(/href=|src=/iu);
        }
        // The landing page lists no share, even when shares are live.
        expect(text(plan.get("index.html"))).not.toContain(shareId);
        const png = plan.get("assets/encrypted-preview.png");
        expect(png instanceof Uint8Array).toBe(true);
        const bytes = png as Uint8Array;
        expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16)).toBe(1200);
        expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(20)).toBe(630);
        expect(
          Reflect.get(
            Object(
              Reflect.get(
                Object(parseJson(text(plan.get(".well-known/pressbed-pubkey.json")))),
                "keys",
              ),
            )[0],
            "kid",
          ),
        ).toBe(first.kid);
      }),
  );
});

describe("writeSite", () => {
  const listing = (dir: string, prefix = ""): string[] =>
    readdirSync(dir).flatMap((name) =>
      statSync(join(dir, name)).isDirectory()
        ? listing(join(dir, name), `${prefix}${name}/`)
        : [`${prefix}${name}`],
    );

  it.effect("writes a plan to disk and replaces the previous site whole", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "pb-site-"));
      const dir = join(root, "site");
      yield* writeSite(
        dir,
        new Map<string, string | Uint8Array>([
          ["a/b.txt", "one"],
          ["c.bin", Uint8Array.from([1, 2])],
        ]),
      );
      expect(listing(dir).sort()).toEqual(["a/b.txt", "c.bin"]);
      yield* writeSite(dir, new Map<string, string | Uint8Array>([["d.txt", "two"]]));
      expect(listing(dir)).toEqual(["d.txt"]);
      expect(readFileSync(join(dir, "d.txt"), "utf8")).toBe("two");
      expect(readdirSync(root)).toEqual(["site"]);
    }),
  );
});
