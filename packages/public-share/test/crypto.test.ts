import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  b64urlDecode,
  b64urlEncode,
  buildWellKnownPubkeyJson,
  canonicalJson,
  compressAndPad,
  decryptEnvelope,
  encryptEnvelope,
  generateDocKey,
  generateEd25519KeyPair,
  generateShareId,
  unpadAndDecompress,
  verifyEnvelope,
} from "../src/crypto.ts";
import type { SigningKeyPair } from "../src/crypto.ts";
import { DOC_KEY_RE, SHARE_ID_RE } from "../src/schema.ts";
import type { ArchivePayloadV1, PbEnvelopeV1 } from "../src/schema.ts";

const archive: ArchivePayloadV1 = {
  format: "pb-archive-v1",
  entry: "index.html",
  pages: { "index.html": "<!doctype html><title>Hi</title><p>Secret é 🙂</p>" },
  externalLinks: [{ label: "Example", href: "https://docs.example.test/a" }],
};

const sign = (pair: SigningKeyPair) => ({ kid: pair.kid, privateKeyPem: pair.privateKeyPem });
const keys = (pair: SigningKeyPair) => [{ kid: pair.kid, publicKey: pair.publicKey }];

const seal = (options: { passphrase?: string; pad?: boolean; expiresAt?: string | null } = {}) =>
  Effect.gen(function* () {
    const pair = yield* generateEd25519KeyPair("k1");
    const shareId = generateShareId();
    const docKey = generateDocKey();
    const envelope = yield* encryptEnvelope({
      archive,
      shareId,
      docKey,
      passphrase: options.passphrase,
      pad: options.pad ?? false,
      expiresAt: options.expiresAt ?? null,
      publishedAt: "2026-12-01T00:00:00.000Z",
      signer: sign(pair),
    });
    return { pair, shareId, docKey, envelope };
  });

const flip = (text: string): string => {
  const head = text.charAt(0) === "A" ? "B" : "A";
  return head + text.slice(1);
};

const failureOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect);

describe("identifiers", () => {
  it("make unique, well-formed ids", () => {
    const ids = new Set(Array.from({ length: 50 }, generateShareId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(SHARE_ID_RE.test(id)).toBe(true);
    expect(DOC_KEY_RE.test(generateDocKey())).toBe(true);
  });

  it("decode base64url strictly", () => {
    expect(b64urlDecode("AAEC")).toEqual(Uint8Array.from([0, 1, 2]));
    expect(b64urlDecode("AA+/")).toBeUndefined();
    expect(b64urlDecode("A")).toBeUndefined();
    expect(b64urlEncode(Uint8Array.from([251, 255]))).toBe("-_8");
  });
});

describe("canonicalJson", () => {
  it("sorts keys, drops undefined and keeps arrays in order", () => {
    expect(canonicalJson({ b: 1, a: [3, { d: undefined, c: null }], e: "x" })).toBe(
      '{"a":[3,{"c":null}],"b":1,"e":"x"}',
    );
  });
});

describe("padding", () => {
  it.effect("pads to a 4096 multiple and strips it again", () =>
    Effect.gen(function* () {
      const input = new TextEncoder().encode("hello hello hello");
      const padded = yield* compressAndPad(input, true);
      expect(padded.length % 4096).toBe(0);
      const back = yield* unpadAndDecompress(padded, true);
      expect(new TextDecoder().decode(back)).toBe("hello hello hello");
    }),
  );

  it.effect("rejects non-zero fill, bad length and bad block size", () =>
    Effect.gen(function* () {
      const padded = yield* compressAndPad(new TextEncoder().encode("abc"), true);
      const dirty = Uint8Array.from(padded);
      dirty[dirty.length - 1] = 1;
      expect((yield* failureOf(unpadAndDecompress(dirty, true))).reason).toBe("padding");
      const badLength = Uint8Array.from(padded);
      new DataView(badLength.buffer).setUint32(0, 0xffff_ffff);
      expect((yield* failureOf(unpadAndDecompress(badLength, true))).reason).toBe("padding");
      expect((yield* failureOf(unpadAndDecompress(padded.subarray(0, 100), true))).reason).toBe(
        "padding",
      );
    }),
  );
});

describe("envelope round trip", () => {
  it.effect("opens with the document key", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal();
      const out = yield* decryptEnvelope({ envelope, docKey, publicKeys: keys(pair) });
      expect(out).toEqual(archive);
      expect(envelope.passphrase).toBe(false);
      expect(envelope.pbkdf2Salt).toBeUndefined();
    }),
  );

  it.effect("opens a padded envelope", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal({ pad: true });
      expect(envelope.padded).toBe(true);
      const out = yield* decryptEnvelope({ envelope, docKey, publicKeys: keys(pair) });
      expect(out).toEqual(archive);
    }),
  );

  it.effect("needs the right passphrase, NFKC-normalised", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal({ passphrase: "café １２３" });
      expect(envelope.passphrase).toBe(true);
      expect(envelope.pbkdf2Iterations).toBe(600_000);
      const ok = yield* decryptEnvelope({
        envelope,
        docKey,
        passphrase: "café 123",
        publicKeys: keys(pair),
      });
      expect(ok).toEqual(archive);
      const wrong = yield* failureOf(
        decryptEnvelope({ envelope, docKey, passphrase: "nope", publicKeys: keys(pair) }),
      );
      expect(wrong.reason).toBe("passphrase");
      const missing = yield* failureOf(
        decryptEnvelope({ envelope, docKey, publicKeys: keys(pair) }),
      );
      expect(missing.reason).toBe("passphrase");
    }),
  );

  it.effect("fails with the wrong document key", () =>
    Effect.gen(function* () {
      const { pair, envelope } = yield* seal();
      const wrong = yield* failureOf(
        decryptEnvelope({ envelope, docKey: generateDocKey(), publicKeys: keys(pair) }),
      );
      expect(wrong.reason).toBe("key");
    }),
  );

  it.effect("fails when the share has expired and passes just before", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal({ expiresAt: "2026-12-15T00:00:00.000Z" });
      const open = yield* decryptEnvelope({
        envelope,
        docKey,
        publicKeys: keys(pair),
        now: new Date("2026-12-14T23:59:59.000Z"),
      });
      expect(open).toEqual(archive);
      const late = yield* failureOf(
        decryptEnvelope({
          envelope,
          docKey,
          publicKeys: keys(pair),
          now: new Date("2026-12-15T00:00:01.000Z"),
        }),
      );
      expect(late.reason).toBe("expired");
    }),
  );
});

describe("tamper detection", () => {
  const tampered = (envelope: PbEnvelopeV1, patch: Partial<PbEnvelopeV1>): PbEnvelopeV1 => ({
    ...envelope,
    ...patch,
  });

  it.effect("rejects any edited envelope field, as a signature failure", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal();
      const edits: ReadonlyArray<Partial<PbEnvelopeV1>> = [
        { ciphertext: flip(envelope.ciphertext) },
        { iv: flip(envelope.iv) },
        { salt: flip(envelope.salt) },
        { padded: true },
        { expiresAt: "2099-01-01T00:00:00.000Z" },
        { passphrase: true },
        { shareId: generateShareId() },
        { kid: "other" },
      ];
      for (const edit of edits) {
        const failure = yield* failureOf(
          decryptEnvelope({ envelope: tampered(envelope, edit), docKey, publicKeys: keys(pair) }),
        );
        expect(failure.reason).toBe("signature");
      }
    }),
  );

  it.effect("rejects a re-signed envelope whose associated data was changed", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal();
      const manifest = { ...envelope.manifest, expiresAt: "2099-01-01T00:00:00.000Z" };
      const failure = yield* failureOf(
        verifyEnvelope(tampered(envelope, { manifest }), keys(pair)),
      );
      expect(failure.reason).toBe("signature");
      void docKey;
    }),
  );

  it.effect("rejects a signature from another key", () =>
    Effect.gen(function* () {
      const { docKey, envelope } = yield* seal();
      const other = yield* generateEd25519KeyPair("k1");
      const failure = yield* failureOf(
        decryptEnvelope({ envelope, docKey, publicKeys: keys(other) }),
      );
      expect(failure.reason).toBe("signature");
    }),
  );

  it.effect("rejects an unknown key id", () =>
    Effect.gen(function* () {
      const { pair, docKey, envelope } = yield* seal();
      const failure = yield* failureOf(
        decryptEnvelope({
          envelope,
          docKey,
          publicKeys: [{ kid: "zzz", publicKey: pair.publicKey }],
        }),
      );
      expect(failure.reason).toBe("signature");
    }),
  );
});

describe("well-known public key file", () => {
  it("is canonical and sorted by kid", () => {
    const body = buildWellKnownPubkeyJson([
      { kid: "b", publicKey: "BBBB" },
      { kid: "a", publicKey: "AAAA" },
    ]);
    expect(body).toBe(
      '{"format":"pressbed-pubkey-v1","keys":[{"alg":"Ed25519","kid":"a","publicKey":"AAAA"},{"alg":"Ed25519","kid":"b","publicKey":"BBBB"}]}\n',
    );
  });
});
