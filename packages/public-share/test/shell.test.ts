import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createDecipheriv, hkdfSync, pbkdf2Sync } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { runInThisContext } from "node:vm";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import vectors from "./golden/vectors.json" with { type: "json" };
import { aadOf, b64urlDecode, canonicalJson, decryptEnvelope, sha256Hex } from "../src/crypto.ts";
import {
  SHELL_SCRIPT,
  buildShellHtml,
  shellCsp,
  shellHeaderCsp,
  shellScript,
  shellScriptHash,
  shellScriptSha256,
} from "../src/decryptor-shell.ts";
import { ArchivePayloadV1, PbEnvelopeV1, PublicKeyEntry } from "../src/schema.ts";

const decodeEnvelope = Schema.decodeUnknownSync(PbEnvelopeV1);
const decodeArchive = Schema.decodeUnknownSync(ArchivePayloadV1);
const decodeKeys = Schema.decodeUnknownSync(Schema.Array(PublicKeyEntry));

const plain = decodeEnvelope(vectors.plain);
const locked = decodeEnvelope(vectors.locked);
const expired = decodeEnvelope(vectors.expired);
const archive = decodeArchive(vectors.archive);
const publicKeys = decodeKeys(vectors.publicKeys);

interface Core {
  readonly canon: (value: unknown) => string;
  readonly openEnvelope: (input: {
    readonly envelope: unknown;
    readonly keys: unknown;
    readonly k?: string;
    readonly passphrase?: string;
    readonly now?: number;
  }) => Promise<unknown>;
}

// Run the exact script the browser runs. With no `document` it publishes its core and stops.
runInThisContext(SHELL_SCRIPT);
const core = Reflect.get(globalThis, "__pbCore") as Core;

const reasonOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "opened",
    (error: unknown) => String(Reflect.get(Object(error), "pbReason")),
  );

const flip = (text: string): string => (text.startsWith("A") ? "B" : "A") + text.slice(1);

describe("golden vectors: Node, an independent node:crypto path and the browser script agree", () => {
  it("opens every vector with the Node implementation", async () => {
    for (const [envelope, passphrase] of [
      [plain, undefined],
      [locked, vectors.passphrase],
    ] as const) {
      const out = await Effect.runPromise(
        decryptEnvelope({
          envelope,
          docKey: vectors.docKey,
          passphrase,
          publicKeys,
          now: new Date("2026-12-07T00:00:00Z"),
        }),
      );
      expect(out).toEqual(archive);
    }
  });

  it("opens with plain node:crypto HKDF, PBKDF2 and AES-GCM, the same bytes WebCrypto uses", () => {
    for (const [envelope, passphrase] of [
      [plain, undefined],
      [locked, vectors.passphrase],
    ] as const) {
      const docKey = b64urlDecode(vectors.docKey) ?? new Uint8Array();
      const stretched =
        passphrase === undefined
          ? new Uint8Array()
          : pbkdf2Sync(
              passphrase.normalize("NFKC"),
              b64urlDecode(envelope.pbkdf2Salt ?? "") ?? "",
              600_000,
              32,
              "sha256",
            );
      const key = Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.concat([docKey, stretched]),
          b64urlDecode(envelope.salt) ?? "",
          `pressbed-e2ee-v1:content:${envelope.shareId}`,
          32,
        ),
      );
      const sealed = Buffer.from(b64urlDecode(envelope.ciphertext) ?? []);
      const decipher = createDecipheriv("aes-256-gcm", key, b64urlDecode(envelope.iv) ?? "");
      decipher.setAAD(Buffer.from(aadOf(envelope)));
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      const padded = Buffer.concat([
        decipher.update(sealed.subarray(0, sealed.length - 16)),
        decipher.final(),
      ]);
      const length = padded.readUInt32BE(0);
      const text = inflateRawSync(padded.subarray(4, 4 + length)).toString("utf8");
      expect(decodeArchive(Reflect.apply(JSON.parse, JSON, [text]))).toEqual(archive);
    }
  });

  it("opens every vector with the browser script", async () => {
    const now = Date.parse("2026-12-07T00:00:00Z");
    expect(
      await core.openEnvelope({ envelope: plain, keys: publicKeys, k: vectors.docKey, now }),
    ).toEqual(archive);
    expect(
      await core.openEnvelope({
        envelope: locked,
        keys: publicKeys,
        k: vectors.docKey,
        passphrase: vectors.passphrase,
        now,
      }),
    ).toEqual(archive);
  });

  it("canonicalises JSON the same way in both", () => {
    const samples: ReadonlyArray<unknown> = [
      null,
      true,
      'line\nbreak   🙂 "q"',
      [1, -2.5, 1e21, [], {}],
      { b: 1, a: { z: [null, "x"], y: 0 }, é: 1, A: 2, "": 3 },
      vectors.plain.manifest,
    ];
    for (const sample of samples) expect(core.canon(sample)).toBe(canonicalJson(sample));
  });
});

describe("browser script verdicts", () => {
  const base = { keys: publicKeys, k: vectors.docKey, now: Date.parse("2026-12-07T00:00:00Z") };

  it("reports expired before it checks anything else", async () => {
    expect(await reasonOf(core.openEnvelope({ ...base, envelope: expired }))).toBe("expired");
    const damaged = { ...expired, signature: flip(expired.signature) };
    expect(await reasonOf(core.openEnvelope({ ...base, envelope: damaged }))).toBe("expired");
  });

  it("reports a changed envelope as tampered, even with the right key", async () => {
    const edits: ReadonlyArray<Partial<PbEnvelopeV1>> = [
      { ciphertext: flip(plain.ciphertext) },
      { iv: flip(plain.iv) },
      { salt: flip(plain.salt) },
      { padded: false },
      { expiresAt: "2999-01-02T00:00:00.000Z" },
      { passphrase: true },
      { signature: flip(plain.signature) },
      { kid: "someone-else" },
    ];
    for (const edit of edits) {
      expect(await reasonOf(core.openEnvelope({ ...base, envelope: { ...plain, ...edit } }))).toBe(
        "tampered",
      );
    }
  });

  it("reports a signature from another key as tampered", async () => {
    const other = [{ kid: "golden-1", publicKey: flip(vectors.publicKeys[0]?.publicKey ?? "") }];
    expect(await reasonOf(core.openEnvelope({ ...base, keys: other, envelope: plain }))).toBe(
      "tampered",
    );
  });

  it("tells an unknown signing key apart from a signature that does not match", async () => {
    const detailOf = (promise: Promise<unknown>): Promise<string> =>
      promise.then(
        () => "opened",
        (error: unknown) =>
          `${String(Reflect.get(Object(error), "pbReason"))}/${String(Reflect.get(Object(error), "pbDetail"))}`,
      );
    const strangers = [{ kid: "stranger-1", publicKey: publicKeys[0]?.publicKey ?? "" }];
    expect(await detailOf(core.openEnvelope({ ...base, keys: strangers, envelope: plain }))).toBe(
      "tampered/unknown-key",
    );
    expect(await detailOf(core.openEnvelope({ ...base, keys: [], envelope: plain }))).toBe(
      "tampered/unknown-key",
    );
    const mismatch = [{ kid: "golden-1", publicKey: flip(vectors.publicKeys[0]?.publicKey ?? "") }];
    expect(await detailOf(core.openEnvelope({ ...base, keys: mismatch, envelope: plain }))).toBe(
      "tampered/undefined",
    );
    expect(
      await detailOf(
        core.openEnvelope({ ...base, envelope: { ...plain, signature: flip(plain.signature) } }),
      ),
    ).toBe("tampered/undefined");
  });

  it("separates a missing key, a wrong key and a malformed key", async () => {
    expect(await reasonOf(core.openEnvelope({ ...base, k: "", envelope: plain }))).toBe(
      "missing-key",
    );
    expect(await reasonOf(core.openEnvelope({ ...base, k: "short", envelope: plain }))).toBe(
      "wrong-key",
    );
    expect(
      await reasonOf(core.openEnvelope({ ...base, k: flip(vectors.docKey), envelope: plain })),
    ).toBe("wrong-key");
  });

  it("asks for a passphrase and tells a wrong one apart", async () => {
    expect(await reasonOf(core.openEnvelope({ ...base, envelope: locked }))).toBe("passphrase");
    expect(
      await reasonOf(core.openEnvelope({ ...base, envelope: locked, passphrase: "wrong" })),
    ).toBe("wrong-passphrase");
    expect(
      await reasonOf(
        core.openEnvelope({ ...base, envelope: locked, passphrase: vectors.passphrase }),
      ),
    ).toBe("opened");
  });

  it("rejects a document with the wrong format", async () => {
    expect(
      await reasonOf(core.openEnvelope({ ...base, envelope: { ...plain, fmt: "pb-e2ee-v0" } })),
    ).toBe("malformed");
    expect(await reasonOf(core.openEnvelope({ ...base, envelope: null }))).toBe("malformed");
  });
});

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];

const elements = (node: Node, out: Element[] = []): Element[] => {
  if ("tagName" in node) out.push(node);
  const own = "childNodes" in node ? node.childNodes : [];
  const content = "content" in node ? node.content.childNodes : [];
  for (const child of [...content, ...own]) elements(child, out);
  return out;
};

const attr = (element: Element, name: string): string | undefined =>
  element.attrs.find((candidate) => candidate.name === name)?.value;

const textOf = (element: Element): string =>
  element.childNodes.map((child) => ("value" in child ? child.value : "")).join("");

describe("shell page", () => {
  const html = buildShellHtml({ envelope: plain, publicKeys, host: "s.example.test" });
  const all = elements(parse(html));
  const script = shellScript(publicKeys);
  const style = textOf(all.find((element) => element.tagName === "style") as Element);

  it("pins its only executable script by hash in the embedded policy", () => {
    const executable = all.filter(
      (element) => element.tagName === "script" && attr(element, "type") !== "application/json",
    );
    expect(executable).toHaveLength(1);
    expect(textOf(executable[0] as Element)).toBe(script);
    const meta = all.find((element) => attr(element, "http-equiv") === "Content-Security-Policy");
    const policy = attr(meta as Element, "content") ?? "";
    expect(policy).toBe(shellCsp(publicKeys));
    expect(policy).toContain(`script-src ${shellScriptHash(publicKeys)}`);
    expect(shellScriptSha256(publicKeys)).toBe(
      Buffer.from(sha256Hex(script), "hex").toString("base64"),
    );
    for (const part of [
      "connect-src 'none'",
      "frame-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "default-src 'none'",
    ]) {
      expect(policy).toContain(part);
    }
    expect(policy).not.toContain("frame-ancestors");
    expect(shellHeaderCsp(publicKeys)).toBe(`${policy}; frame-ancestors 'none'`);
  });

  it("changes the pinned hash when the key ring changes, and bakes the ring into the script", () => {
    const rotated = [...publicKeys, { kid: "golden-2", publicKey: publicKeys[0]?.publicKey ?? "" }];
    expect(shellScriptSha256(rotated)).not.toBe(shellScriptSha256(publicKeys));
    expect(script).toContain(publicKeys[0]?.publicKey ?? "missing");
    expect(SHELL_SCRIPT).not.toContain(publicKeys[0]?.publicKey ?? "missing");
  });

  it("shows the document in an opaque sandbox with no permissions", () => {
    const frames = all.filter((element) => element.tagName === "iframe");
    expect(frames).toHaveLength(1);
    expect(attr(frames[0] as Element, "sandbox")).toBe("");
    expect(attr(frames[0] as Element, "src")).toBeUndefined();
  });

  it("embeds only the envelope as data, never the document key or a passphrase", () => {
    const blocks = all.filter((element) => attr(element, "type") === "application/json");
    expect(blocks.map((block) => attr(block, "id"))).toEqual(["pb-envelope"]);
    expect(decodeEnvelope(Reflect.apply(JSON.parse, JSON, [textOf(blocks[0] as Element)]))).toEqual(
      plain,
    );
    expect(html).not.toContain(vectors.docKey);
    expect(html).not.toContain(vectors.passphrase);
  });

  it("escapes characters that could end the data block or split a script line", () => {
    const hostile = { ...plain, kid: "a<b>&c\u2028d\u2029e" };
    const block =
      buildShellHtml({ envelope: hostile, publicKeys }).match(
        /id="pb-envelope">(.*?)<\/script>/su,
      )?.[1] ?? "";
    for (const bad of ["<", ">", "&", "\u2028", "\u2029"]) expect(block).not.toContain(bad);
    expect(Reflect.apply(JSON.parse, JSON, [block])).toEqual(hostile);
  });

  it("carries a fixed generic card that names no document", () => {
    const meta = (name: string): string | undefined =>
      attr(
        all.find(
          (element) => attr(element, "property") === name || attr(element, "name") === name,
        ) as Element,
        "content",
      );
    expect(meta("og:title")).toBe("Encrypted Pressbed Document");
    expect(meta("og:image")).toBe(
      "https://s.example.test/assets/encrypted-preview.png?card=pressbed-v3",
    );
    expect(meta("twitter:card")).toBe("summary_large_image");
    expect(buildShellHtml({ envelope: plain, publicKeys })).not.toContain("og:image");
  });

  it("has the key entry form, the passphrase form, the page tabs and the links drawer", () => {
    const ids = all.map((element) => attr(element, "id"));
    for (const id of [
      "pb-keyform",
      "pb-key",
      "pb-pass",
      "pb-pw",
      "pb-tabs",
      "pb-drawer",
      "pb-links",
      "pb-frame",
    ]) {
      expect(ids).toContain(id);
    }
    expect(html).toContain("Open in Safari");
  });

  it("has the unified nav, pager, panel and Colophon", () => {
    const ids = all.map((element) => attr(element, "id"));
    for (const id of [
      "pb-nav",
      "pb-pager",
      "pb-pgbtn",
      "pb-prev",
      "pb-next",
      "pb-colo",
      "pb-scrim",
      "pb-ptabs",
      "pb-pagelist",
      "pb-props",
      "pb-kicker",
      "pb-facts",
    ]) {
      expect(ids).toContain(id);
    }
    const links = all.find((element) => attr(element, "id") === "pb-links") as Element;
    expect(links.tagName).toBe("ol");
    const drawer = all.find((element) => attr(element, "id") === "pb-drawer") as Element;
    expect(attr(drawer, "aria-modal")).toBe("false");
    expect(attr(drawer, "role")).toBe("dialog");
    const brand = all.find((element) => attr(element, "class") === "brand") as Element;
    expect(textOf(brand)).toBe("Pressbed");
  });

  it("follows the OS theme with Flexoki colours and has no theme toggle", () => {
    const themeColors = all
      .filter((element) => element.tagName === "meta" && attr(element, "name") === "theme-color")
      .map((element) => `${attr(element, "media")}=${attr(element, "content")}`);
    expect(themeColors).toEqual([
      "(prefers-color-scheme: light)=#FFFCF0",
      "(prefers-color-scheme: dark)=#100F0F",
    ]);
    const scheme = all.find(
      (element) => element.tagName === "meta" && attr(element, "name") === "color-scheme",
    ) as Element;
    expect(attr(scheme, "content")).toBe("light dark");
    const ids = all.map((element) => attr(element, "id"));
    expect(ids).not.toContain("pb-theme");
    expect(html).not.toMatch(/data-theme|i-sun|i-moon|syncTheme/u);
    expect(style).toContain("prefers-color-scheme");
  });

  it("is flat: no shadow, no innerHTML, and a masked key and passphrase", () => {
    expect(style.length).toBeGreaterThan(1000);
    expect(style).not.toContain("box-shadow");
    expect(SHELL_SCRIPT).not.toContain("innerHTML");
    for (const id of ["pb-key", "pb-pw"]) {
      const input = all.find((element) => attr(element, "id") === id) as Element;
      expect(input.tagName).toBe("input");
      expect(attr(input, "type")).toBe("password");
    }
  });

  it("says plainly what happens with no JavaScript", () => {
    const heading = all.find((element) => attr(element, "id") === "pb-title") as Element;
    expect(textOf(heading)).toBe("This document needs JavaScript");
    const status = all.find((element) => attr(element, "id") === "pb-status") as Element;
    expect(attr(status, "role")).toBe("status");
  });

  it("keeps the top nav sticky and opaque for Safari edge sampling and scopes top safe-area to standalone", () => {
    expect(style).toContain(
      ".nav{flex:none;position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--ui);padding:var(--safe-top) env(safe-area-inset-right,0px) 0 env(safe-area-inset-left,0px)}",
    );
    expect(style).toContain(
      "@media (display-mode:standalone){:root{--safe-top:env(safe-area-inset-top,0px)}}",
    );
  });

  it("is the same page for every share except the envelope block and card host", () => {
    const other = buildShellHtml({ envelope: locked, publicKeys, host: "s.example.test" });
    const strip = (text: string): string =>
      text.replace(/<script type="application\/json"[^>]*>.*?<\/script>/gu, "");
    expect(strip(other)).toBe(strip(html));
  });
});
