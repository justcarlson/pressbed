/**
 * Regenerates `vectors.json`. Run it by hand only when the envelope format changes:
 *   node packages/public-share/test/golden/generate.ts
 * The fixture holds no private key. The signing key is made here, used once and dropped.
 */
import { Effect } from "effect";
import { writeFileSync } from "node:fs";
import { encryptEnvelope, generateEd25519KeyPair } from "../../src/crypto.ts";
import type { ArchivePayloadV1 } from "../../src/schema.ts";

const archive: ArchivePayloadV1 = {
  format: "pb-archive-v1",
  entry: "index.html",
  pages: {
    "index.html":
      '<!doctype html><title>Golden</title><h1 id="top">Golden é \u{1F642}</h1><a href="about:srcdoc#top">top</a>',
    "two.html": "<!doctype html><title>Two</title><p>Second page</p>",
  },
  externalLinks: [{ label: "Example docs", href: "https://docs.example.test/golden" }],
};

// Fixed, public, test-only inputs. The share id and key are not used anywhere else.
const shareId = "Z29sZGVuLXNoYXJlLWlkLT";
const docKey = "Z29sZGVuLWRvYy1rZXktMDAwMDAwMDAwMDAwMDAwMDA";
const passphrase = "correct horse Ａbattery";

const fixed = (start: number) => (length: number) =>
  Uint8Array.from({ length }, (_, i) => (start + i) & 255);

const program = Effect.gen(function* () {
  const pair = yield* generateEd25519KeyPair("golden-1");
  const signer = { kid: pair.kid, privateKeyPem: pair.privateKeyPem };
  const base = {
    archive,
    shareId,
    docKey,
    pad: true,
    publishedAt: "2026-12-01T00:00:00.000Z",
    signer,
    random: fixed(7),
  };
  const plain = yield* encryptEnvelope({ ...base, expiresAt: "2999-01-01T00:00:00.000Z" });
  const locked = yield* encryptEnvelope({ ...base, expiresAt: null, passphrase });
  const expired = yield* encryptEnvelope({ ...base, expiresAt: "2026-12-02T00:00:00.000Z" });
  writeFileSync(
    new URL("./vectors.json", import.meta.url),
    `${JSON.stringify({ shareId, docKey, passphrase, publicKeys: [{ kid: pair.kid, publicKey: pair.publicKey }], archive, plain, locked, expired }, null, 2)}\n`,
  );
});

Effect.runPromise(program).then(
  () => console.log("wrote vectors.json"),
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
