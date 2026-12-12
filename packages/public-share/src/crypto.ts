/**
 * The `pb-e2ee-v1` cryptography. Every primitive is native: WebCrypto (`crypto.subtle`) for
 * HKDF, PBKDF2, AES-256-GCM and Ed25519, `node:crypto` for SHA-256 and randomness, and
 * `node:zlib` for `deflate-raw`. There is no pure-JavaScript crypto here.
 *
 * Layout of a share:
 *   - `K_doc`: 256 random bits. It lives in the URL fragment only, never on the server.
 *   - With a passphrase, `IKM = K_doc || PBKDF2-HMAC-SHA256(passphrase, pbkdf2Salt, 600000, 32)`.
 *   - `K_content` and `K_meta` come from HKDF-SHA-256 over the IKM with the envelope `salt`.
 *   - The archive is deflated, optionally padded to 4 KiB, and sealed with AES-256-GCM. The
 *     associated data binds `fmt`, `shareId`, `version`, `mode`, `expiresAt`, `passphrase` and
 *     `contentType`, so a change to any of them fails the tag.
 *   - An Ed25519 signature covers a manifest that holds the SHA-256 of the sealed payload and of
 *     the associated data, so the edge cannot swap or edit a share without the signing key.
 */
import { Effect, Schema, Struct } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  ARCHIVE_CONTENT_TYPE,
  ArchivePayloadV1,
  CryptoError,
  ENVELOPE_FORMAT,
  PBKDF2_ITERATIONS,
  SHARE_ID_RE,
} from "./schema.ts";
import type { PbEnvelopeV1, PbManifest, PublicKeyEntry } from "./schema.ts";

/** A byte array that WebCrypto accepts. */
export type Bytes = Uint8Array<ArrayBuffer>;

export const toBytes = (source: ArrayLike<number>): Bytes => Uint8Array.from(source);

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const utf8 = (text: string): Bytes => toBytes(encoder.encode(text));

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/u;
export const b64urlEncode = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** Strict base64url. Returns `undefined` for any character outside the alphabet. */
export const b64urlDecode = (text: string): Bytes | undefined =>
  BASE64URL_RE.test(text) && text.length % 4 !== 1
    ? toBytes(Buffer.from(text, "base64url"))
    : undefined;

const fail = (reason: CryptoError["reason"], message: string) =>
  new CryptoError({ reason, message });

/** `value`, or the failure when it is `undefined`. */
const required = <A>(value: A | undefined, error: CryptoError): Effect.Effect<A, CryptoError> =>
  Effect.fromNullishOr(value).pipe(Effect.mapError(() => error));

/** Run a native call. Any throw or rejection becomes `error`. */
const attempt = <A>(run: () => Promise<A>, error: CryptoError): Effect.Effect<A, CryptoError> =>
  Effect.tryPromise({ try: run, catch: () => error });

const attemptSync = <A>(run: () => A, error: CryptoError): Effect.Effect<A, CryptoError> =>
  Effect.try({ try: run, catch: () => error });

const decodeB64 = (text: string, what: string): Effect.Effect<Bytes, CryptoError> =>
  required(b64urlDecode(text), fail("format", `${what} is not base64url.`));

const decodeDocKey = (text: string): Effect.Effect<Bytes, CryptoError> =>
  decodeB64(text, "The document key").pipe(
    Effect.filterOrFail(
      (key) => key.length === 32,
      () => fail("key", "The document key must be 32 bytes."),
    ),
  );

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

/** Code-unit order, the order of `canonicalJson` keys. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// --- Identifiers and keys ----------------------------------------------------------------------

/** 128 random bits as 22 base64url characters. */
export const generateShareId = (): string => b64urlEncode(randomBytes(16));

/** 256 random bits as 43 base64url characters. */
export const generateDocKey = (): string => b64urlEncode(randomBytes(32));

const PEM_HEAD = "-----BEGIN PRIVATE KEY-----";
const PEM_FOOT = "-----END PRIVATE KEY-----";

export interface SigningKeyPair {
  readonly kid: string;
  /** PKCS#8 PEM. Keep it secret. */
  readonly privateKeyPem: string;
  /** The raw 32-byte public key as base64url. It goes in the config and the key ring. */
  readonly publicKey: string;
}

export const generateEd25519KeyPair = (kid: string): Effect.Effect<SigningKeyPair, CryptoError> =>
  attempt(
    async () => {
      const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
      const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
      const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
      const body = Buffer.from(pkcs8)
        .toString("base64")
        .replace(/.{64}(?=.)/gu, "$&\n");
      return {
        kid,
        privateKeyPem: `${PEM_HEAD}\n${body}\n${PEM_FOOT}\n`,
        publicKey: b64urlEncode(raw),
      };
    },
    fail("key", "Ed25519 key generation failed."),
  );

/**
 * The PKCS#8 DER bytes of a private key. Accepts a PEM block, or the DER as one line of base64 or
 * base64url, as a secret store holds it.
 */
const privateKeyDer = (text: string): Bytes | undefined => {
  const trimmed = text.trim();
  if (trimmed.startsWith(PEM_HEAD)) {
    if (!trimmed.endsWith(PEM_FOOT)) return undefined;
    const body = trimmed.slice(PEM_HEAD.length, trimmed.length - PEM_FOOT.length);
    return /^[A-Za-z0-9+/=\s]+$/u.test(body)
      ? toBytes(Buffer.from(body.replace(/\s+/gu, ""), "base64"))
      : undefined;
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(trimmed)) return undefined;
  const der = toBytes(Buffer.from(trimmed.replace(/-/gu, "+").replace(/_/gu, "/"), "base64"));
  return der.length === 0 ? undefined : der;
};

const importPrivateKey = (
  text: string,
  extractable = false,
): Effect.Effect<CryptoKey, CryptoError> =>
  required(
    privateKeyDer(text),
    fail("key", "The signing key is not a PKCS#8 PEM or base64 DER."),
  ).pipe(
    Effect.flatMap((der) =>
      attempt(
        () => subtle.importKey("pkcs8", der, { name: "Ed25519" }, extractable, ["sign"]),
        fail("key", "The signing key could not be imported."),
      ),
    ),
  );

/** The key id of a raw public key: `pb-` and the first 8 hex digits of SHA-256 of its base64url. */
export const kidOfPublicKey = (publicKey: string): string =>
  `pb-${sha256Hex(publicKey).slice(0, 8)}`;

/**
 * The public half of an Ed25519 private key (PEM or base64 DER), as unpadded base64url, with its
 * derived key id.
 */
export const derivePublicKeyFromPrivate = (
  privateKeyPemOrDer: string,
): Effect.Effect<{ readonly kid: string; readonly publicKey: string }, CryptoError> => {
  const underived = fail("key", "The public key could not be derived.");
  return importPrivateKey(privateKeyPemOrDer, true).pipe(
    Effect.flatMap((key) => attempt(() => subtle.exportKey("jwk", key), underived)),
    Effect.flatMap((jwk) => required(jwk.x === "" ? undefined : jwk.x, underived)),
    Effect.map((publicKey) => ({ kid: kidOfPublicKey(publicKey), publicKey })),
  );
};

export const importPublicKey = (publicKey: string): Effect.Effect<CryptoKey, CryptoError> =>
  decodeB64(publicKey, "The public key").pipe(
    Effect.flatMap((raw) =>
      attempt(
        () => subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]),
        fail("key", "The public key could not be imported."),
      ),
    ),
  );

// --- Canonical JSON ----------------------------------------------------------------------------

const JSON_SCALARS = new Set(["boolean", "number", "string"]);

/**
 * Deterministic JSON: object keys sorted by code unit, no whitespace, `undefined` members left
 * out. The decryptor shell holds a byte-for-byte twin of this function. Values that JSON cannot
 * hold (a function, a `NaN`) become `null`; inputs here are always schema-typed JSON.
 */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const members = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => byCodeUnit(a, b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${members.join(",")}}`;
  }
  // `JSON.stringify` writes a non-finite number as `null`.
  return value === null || JSON_SCALARS.has(typeof value) ? JSON.stringify(value) : "null";
};

// --- Key derivation ----------------------------------------------------------------------------

export interface DeriveInput {
  readonly docKey: Uint8Array;
  readonly shareId: string;
  readonly salt: Uint8Array;
  readonly passphrase?: string | undefined;
  readonly pbkdf2Salt?: Uint8Array | undefined;
  readonly pbkdf2Iterations?: number | undefined;
}

export interface DerivedKeys {
  /** The AES-256-GCM key for the sealed archive. */
  readonly content: CryptoKey;
  /** 32 bytes reserved for metadata binding. It is domain-separated from `content`. */
  readonly meta: Uint8Array;
}

/** Passphrases are NFKC-normalised, so the CLI and the browser derive the same bytes. */
export const normalizePassphrase = (passphrase: string): Bytes =>
  utf8(passphrase.normalize("NFKC"));

const MAX_PBKDF2_ITERATIONS = 10_000_000;

/** PBKDF2-HMAC-SHA256 of the passphrase: 32 bytes. */
const stretch = async (passphrase: string, salt: Uint8Array, iterations: number) => {
  const material = await subtle.importKey("raw", normalizePassphrase(passphrase), "PBKDF2", false, [
    "deriveBits",
  ]);
  const params = { name: "PBKDF2", hash: "SHA-256", salt: toBytes(salt), iterations };
  return new Uint8Array(await subtle.deriveBits(params, material, 256));
};

export const deriveKeys = (input: DeriveInput): Effect.Effect<DerivedKeys, CryptoError> => {
  const { passphrase, pbkdf2Salt } = input;
  const iterations = input.pbkdf2Iterations ?? PBKDF2_ITERATIONS;
  const outOfRange = iterations < PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS;
  if (passphrase !== undefined && (pbkdf2Salt === undefined || outOfRange)) {
    return Effect.fail(
      fail("passphrase", "The passphrase parameters are missing or out of range."),
    );
  }
  return attempt(
    async () => {
      const ikm =
        passphrase === undefined || pbkdf2Salt === undefined
          ? toBytes(input.docKey)
          : toBytes(
              Buffer.concat([input.docKey, await stretch(passphrase, pbkdf2Salt, iterations)]),
            );
      const base = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
      const hkdf = { name: "HKDF", hash: "SHA-256", salt: toBytes(input.salt) };
      const bits = (label: string) =>
        subtle.deriveBits(
          { ...hkdf, info: utf8(`pressbed-e2ee-v1:${label}:${input.shareId}`) },
          base,
          256,
        );
      const content = await subtle.importKey("raw", await bits("content"), "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]);
      return { content, meta: new Uint8Array(await bits("meta")) };
    },
    fail("key", "Key derivation failed."),
  );
};

// --- Compression and padding -------------------------------------------------------------------

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const PAD_BLOCK = 4096;

/** The padded size of `length` bytes: the next multiple of 4096. */
const paddedSize = (length: number): number => Math.ceil(length / PAD_BLOCK) * PAD_BLOCK;

/** `deflate-raw`, then, when asked, a 4-byte big-endian length and zeros up to a 4096 multiple. */
export const compressAndPad = (
  bytes: Uint8Array,
  pad4KiB: boolean,
): Effect.Effect<Bytes, CryptoError> =>
  attemptSync(
    () => {
      const packed = toBytes(deflateRawSync(bytes, { level: 9 }));
      if (!pad4KiB) return packed;
      const out = new Uint8Array(paddedSize(4 + packed.length));
      new DataView(out.buffer).setUint32(0, packed.length);
      out.set(packed, 4);
      return out;
    },
    fail("format", "Compression failed."),
  );

/** The inverse of `compressAndPad`. The length, the zero fill and the block size are strict. */
export const unpadAndDecompress = (
  bytes: Uint8Array,
  padded: boolean,
): Effect.Effect<Bytes, CryptoError> =>
  Effect.gen(function* () {
    let packed: Uint8Array = bytes;
    if (padded) {
      if (bytes.length < PAD_BLOCK || bytes.length % PAD_BLOCK !== 0) {
        return yield* fail("padding", "The padded payload is not a multiple of 4096 bytes.");
      }
      const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
      // A prefix that fits rounds up to exactly the payload size.
      if (paddedSize(4 + length) !== bytes.length) {
        return yield* fail("padding", "The padded payload has a bad length prefix.");
      }
      if (bytes.subarray(4 + length).some((byte) => byte !== 0)) {
        return yield* fail("padding", "The padding is not all zeros.");
      }
      packed = bytes.subarray(4, 4 + length);
    }
    return yield* attemptSync(
      () => toBytes(inflateRawSync(packed, { maxOutputLength: MAX_ARCHIVE_BYTES })),
      fail("format", "The payload does not inflate."),
    );
  });

// --- Envelope ----------------------------------------------------------------------------------

const AAD_KEYS = [
  "fmt",
  "shareId",
  "version",
  "mode",
  "expiresAt",
  "passphrase",
  "contentType",
] as const;
type AadFields = Pick<PbEnvelopeV1, (typeof AAD_KEYS)[number]>;

export const aadOf = (envelope: AadFields): string =>
  canonicalJson(Struct.pick(envelope, AAD_KEYS));

const PAYLOAD_KEYS = [
  "salt",
  "pbkdf2Salt",
  "pbkdf2Iterations",
  "iv",
  "padded",
  "ciphertext",
] as const;
type PayloadFields = Pick<PbEnvelopeV1, (typeof PAYLOAD_KEYS)[number]>;

/** Everything that decides how the sealed bytes open, hashed into the signed manifest. */
export const payloadSha256Of = (envelope: PayloadFields): string =>
  sha256Hex(canonicalJson(Struct.pick(envelope, PAYLOAD_KEYS)));

export interface Signer {
  readonly kid: string;
  /** The PKCS#8 PEM from `generateEd25519KeyPair`. */
  readonly privateKeyPem: string;
}

/** Sign or verify raw bytes, such as the canonical manifest or the Mode 2 `manifest.sig.json`. */
export const signBytes = (data: Uint8Array, signer: Signer): Effect.Effect<string, CryptoError> =>
  importPrivateKey(signer.privateKeyPem).pipe(
    Effect.flatMap((key) =>
      attempt(
        async () => b64urlEncode(new Uint8Array(await subtle.sign("Ed25519", key, toBytes(data)))),
        fail("signature", "Signing failed."),
      ),
    ),
  );

export const verifyBytes = (
  data: Uint8Array,
  signature: string,
  publicKey: string,
): Effect.Effect<boolean, CryptoError> =>
  Effect.all([importPublicKey(publicKey), decodeB64(signature, "The signature")]).pipe(
    Effect.flatMap(([key, sig]) =>
      attempt(
        () => subtle.verify("Ed25519", key, sig, toBytes(data)),
        fail("signature", "Verification failed."),
      ),
    ),
  );

export interface EncryptInput {
  readonly archive: ArchivePayloadV1;
  readonly shareId: string;
  readonly docKey: string;
  readonly passphrase?: string | undefined;
  readonly pad: boolean;
  readonly expiresAt: string | null;
  readonly publishedAt: string;
  readonly signer: Signer;
  /** Random bytes. Tests pass a fixed source for golden vectors. */
  readonly random?: ((length: number) => Uint8Array) | undefined;
}

/** The AES-256-GCM parameters of a sealed archive. */
const gcm = (iv: Bytes, aad: string) => ({
  name: "AES-GCM",
  iv,
  additionalData: utf8(aad),
  tagLength: 128,
});

export const encryptEnvelope = (input: EncryptInput): Effect.Effect<PbEnvelopeV1, CryptoError> =>
  Effect.gen(function* () {
    const random = (length: number) => toBytes((input.random ?? randomBytes)(length));
    if (!SHARE_ID_RE.test(input.shareId))
      return yield* fail("format", "The share id must be 22 base64url characters.");
    const docKey = yield* decodeDocKey(input.docKey);
    const packed = yield* compressAndPad(utf8(canonicalJson(input.archive)), input.pad);
    const salt = random(16);
    const iv = random(12);
    const withPassphrase = input.passphrase !== undefined;
    const pbkdf2Salt = withPassphrase ? random(16) : undefined;
    const keys = yield* deriveKeys({
      docKey,
      shareId: input.shareId,
      salt,
      passphrase: input.passphrase,
      pbkdf2Salt,
    });
    const aadFields: AadFields = {
      fmt: ENVELOPE_FORMAT,
      shareId: input.shareId,
      version: 1,
      mode: "e2ee",
      expiresAt: input.expiresAt,
      passphrase: withPassphrase,
      contentType: ARCHIVE_CONTENT_TYPE,
    };
    const aad = aadOf(aadFields);
    const sealed = yield* attempt(
      async () => new Uint8Array(await subtle.encrypt(gcm(iv, aad), keys.content, packed)),
      fail("ciphertext", "Encryption failed."),
    );
    const body: PayloadFields = {
      salt: b64urlEncode(salt),
      ...(pbkdf2Salt === undefined
        ? {}
        : { pbkdf2Salt: b64urlEncode(pbkdf2Salt), pbkdf2Iterations: PBKDF2_ITERATIONS }),
      iv: b64urlEncode(iv),
      padded: input.pad,
      ciphertext: b64urlEncode(sealed),
    };
    const manifest: PbManifest = {
      shareId: input.shareId,
      version: 1,
      mode: "e2ee",
      payloadSha256: payloadSha256Of(body),
      aadSha256: sha256Hex(aad),
      publishedAt: input.publishedAt,
      expiresAt: input.expiresAt,
      kid: input.signer.kid,
    };
    const signature = yield* signBytes(utf8(canonicalJson(manifest)), input.signer);
    return { ...aadFields, ...body, manifest, signature, kid: input.signer.kid };
  });

/** The manifest fields that must equal their envelope twins. */
const BOUND_KEYS = ["shareId", "version", "mode", "expiresAt", "kid"] as const;

/** Check the signature and every binding between the manifest and the envelope. */
export const verifyEnvelope = (
  envelope: PbEnvelopeV1,
  publicKeys: ReadonlyArray<PublicKeyEntry>,
): Effect.Effect<void, CryptoError> =>
  Effect.gen(function* () {
    const { manifest } = envelope;
    const bound =
      BOUND_KEYS.every((key) => manifest[key] === envelope[key]) &&
      manifest.aadSha256 === sha256Hex(aadOf(envelope)) &&
      manifest.payloadSha256 === payloadSha256Of(envelope);
    if (!bound) return yield* fail("signature", "The manifest does not match the envelope.");
    const entry = publicKeys.find((candidate) => candidate.kid === envelope.kid);
    if (entry === undefined) return yield* fail("signature", "No public key matches the key id.");
    const data = utf8(canonicalJson(manifest));
    const valid = yield* verifyBytes(data, envelope.signature, entry.publicKey);
    if (!valid) return yield* fail("signature", "The signature is not valid.");
  });

export interface DecryptInput {
  readonly envelope: PbEnvelopeV1;
  readonly docKey: string;
  readonly passphrase?: string | undefined;
  readonly publicKeys: ReadonlyArray<PublicKeyEntry>;
  /** The clock for the expiry check. Defaults to now. */
  readonly now?: Date | undefined;
}

const decodeArchive = Schema.decodeUnknownEffect(Schema.fromJsonString(ArchivePayloadV1));

export const decryptEnvelope = (
  input: DecryptInput,
): Effect.Effect<ArchivePayloadV1, CryptoError> =>
  Effect.gen(function* () {
    const { envelope } = input;
    yield* verifyEnvelope(envelope, input.publicKeys);
    const now = (input.now ?? new Date()).getTime();
    if (envelope.expiresAt !== null && !(now <= Date.parse(envelope.expiresAt))) {
      return yield* fail("expired", "This share has expired.");
    }
    const docKey = yield* decodeDocKey(input.docKey);
    if (envelope.passphrase && input.passphrase === undefined) {
      return yield* fail("passphrase", "This share needs a passphrase.");
    }
    const salt = yield* decodeB64(envelope.salt, "The salt");
    const iv = yield* decodeB64(envelope.iv, "The iv");
    const sealed = yield* decodeB64(envelope.ciphertext, "The ciphertext");
    const pbkdf2Salt =
      envelope.pbkdf2Salt === undefined
        ? undefined
        : yield* decodeB64(envelope.pbkdf2Salt, "The PBKDF2 salt");
    const keys = yield* deriveKeys({
      docKey,
      shareId: envelope.shareId,
      salt,
      passphrase: envelope.passphrase ? input.passphrase : undefined,
      pbkdf2Salt,
      pbkdf2Iterations: envelope.pbkdf2Iterations,
    });
    const reason = envelope.passphrase ? "passphrase" : "key";
    const packed = yield* attempt(
      async () =>
        new Uint8Array(await subtle.decrypt(gcm(iv, aadOf(envelope)), keys.content, sealed)),
      fail(reason, "The key or passphrase is wrong, or the data changed."),
    );
    const plaintext = yield* unpadAndDecompress(packed, envelope.padded);
    const text = yield* attemptSync(
      () => decoder.decode(plaintext),
      fail("format", "The archive is not UTF-8."),
    );
    return yield* decodeArchive(text).pipe(
      Effect.mapError(() => fail("format", "The archive does not match pb-archive-v1.")),
    );
  });

// --- Public key file ---------------------------------------------------------------------------

/** The body of `/.well-known/pressbed-pubkey.json`: the key ring, sorted by `kid`. */
export const buildWellKnownPubkeyJson = (publicKeys: ReadonlyArray<PublicKeyEntry>): string =>
  `${canonicalJson({
    format: "pressbed-pubkey-v1",
    keys: [...publicKeys]
      .sort((a, b) => byCodeUnit(a.kid, b.kid))
      .map((entry) => ({ kid: entry.kid, alg: "Ed25519", publicKey: entry.publicKey })),
  })}\n`;
