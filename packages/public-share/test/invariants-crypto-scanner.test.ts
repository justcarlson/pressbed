/**
 * Public-share safety invariants over generated data.
 *
 * Ed25519: every payload signs and verifies, and one flipped bit in the payload or the signature,
 * or the wrong public key, never verifies. Scanner: a credential anywhere in a page blocks every
 * publish mode, an allow token never lets a credential through, and no finding carries the value.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import * as fc from "fast-check";
import {
  b64urlDecode,
  b64urlEncode,
  generateEd25519KeyPair,
  signBytes,
  verifyBytes,
} from "../src/crypto.ts";
import { findAll, findingToken, scanPages } from "../src/scanner.ts";

const SEED = 20261209;
const run = <T>(arb: fc.Arbitrary<T>, numRuns: number, seed: number) =>
  fc.sample(arb, { numRuns, seed });

const flipBit = (bytes: Uint8Array, bit: number): Uint8Array => {
  const copy = Uint8Array.from(bytes);
  const at = bit % (copy.length * 8);
  copy[at >> 3] = (copy[at >> 3] ?? 0) ^ (1 << (at & 7));
  return copy;
};

/** True only when verification ran and said yes. An error is a rejection too. */
const accepted = (data: Uint8Array, signature: string, publicKey: string) =>
  Effect.exit(verifyBytes(data, signature, publicKey)).pipe(
    Effect.map((exit) => Exit.isSuccess(exit) && exit.value),
  );

describe("Ed25519 sign and verify", () => {
  it.effect("every payload round-trips, and any single-bit flip fails", () =>
    Effect.gen(function* () {
      const pair = yield* generateEd25519KeyPair("k1");
      const other = yield* generateEd25519KeyPair("k2");
      const signer = { kid: pair.kid, privateKeyPem: pair.privateKeyPem };
      const arb = fc.tuple(fc.uint8Array({ minLength: 1, maxLength: 512 }), fc.nat(), fc.nat());
      for (const [payload, payloadBit, sigBit] of run(arb, 60, SEED)) {
        const signature = yield* signBytes(payload, signer);
        assert.isTrue(yield* accepted(payload, signature, pair.publicKey));
        assert.isFalse(yield* accepted(payload, signature, other.publicKey), "wrong key");
        assert.isFalse(
          yield* accepted(flipBit(payload, payloadBit), signature, pair.publicKey),
          `payload bit ${payloadBit}`,
        );
        const raw = b64urlDecode(signature) ?? new Uint8Array();
        assert.strictEqual(raw.length, 64);
        const forged = b64urlEncode(flipBit(raw, sigBit));
        assert.isFalse(yield* accepted(payload, forged, pair.publicKey), `sig bit ${sigBit}`);
      }
      const empty = yield* signBytes(new Uint8Array(), signer);
      assert.isTrue(yield* accepted(new Uint8Array(), empty, pair.publicKey));
      assert.isFalse(yield* accepted(new Uint8Array([0]), empty, pair.publicKey));
    }),
  );
});

// Prefixes are joined at run time so no literal here looks like a live secret.
const join = (...parts: ReadonlyArray<string>) => parts.join("");
const body = (pattern: RegExp) => fc.stringMatching(pattern);
const pemArb = fc
  .tuple(
    fc.constantFrom("", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "),
    body(/^[A-Za-z0-9+/]{16,64}$/),
  )
  .map(([kind, b64]) => join("-----BEGIN ", kind, "PRIVATE", " KEY-----\n", b64, "\n-----END"));
const credentialArb: fc.Arbitrary<string> = fc.oneof(
  pemArb,
  fc
    .tuple(fc.constantFrom("pb", "tp"), body(/^[A-Za-z0-9_-]{16,40}$/))
    .map(([prefix, rest]) => join(prefix, "_", rest)),
  fc
    .tuple(fc.constantFrom("cfp", "cfut"), body(/^[A-Za-z0-9_-]{16,40}$/))
    .map(([prefix, rest]) => join(prefix, "_", rest)),
  body(/^[A-Za-z0-9._-]{20,40}$/).map((rest) => join("st", ".", rest)),
  body(/^[0-9A-Z]{16}$/).map((rest) => join("AK", "IA", rest)),
  fc
    .tuple(fc.constantFrom("p", "o", "u", "s", "r"), body(/^[A-Za-z0-9]{30,40}$/))
    .map(([kind, rest]) => join("gh", kind, "_", rest)),
  fc
    .tuple(fc.constantFrom("", "ant-", "proj-"), body(/^[A-Za-z0-9_-]{20,40}$/))
    .map(([kind, rest]) => join("sk", "-", kind, rest)),
  body(/^[A-Za-z0-9-]{10,30}$/).map((rest) => join("xo", "xb-", rest)),
  fc
    .tuple(
      body(/^[A-Za-z0-9_-]{8,24}$/),
      body(/^[A-Za-z0-9_-]{8,24}$/),
      body(/^[A-Za-z0-9_-]{8,24}$/),
    )
    .map(([a, b, c]) => join("ey", "J", a, ".ey", "J", b, ".", c)),
);

/** Where a secret can hide in a page. */
const contexts: ReadonlyArray<(secret: string) => string> = [
  (secret) => `<p>${secret}</p>`,
  (secret) => `<code>Authorization: Bearer ${secret}</code>`,
  (secret) => `<a href="https://example.test/?key=${secret}">x</a>`,
  (secret) => `<!-- ${secret} -->`,
  (secret) => `<script>const key = "${secret}";</script>`,
  (secret) => `<pre>\n\nexport TOKEN=${secret}\n</pre>`,
  (secret) => `<meta name="k" content='${secret}'>`,
];
const fillerArb = fc.string({ maxLength: 60 });

describe("scanner blocks credentials", () => {
  it.effect("a credential in any page and context blocks both modes, even when allowed", () =>
    Effect.gen(function* () {
      const arb = fc.record({
        secret: credentialArb,
        wrap: fc.constantFrom(...contexts),
        before: fillerArb,
        after: fillerArb,
        page: fc.constantFrom("index.html", "a/b.html", "notes.md"),
        others: fc.dictionary(fc.constantFrom("x.html", "y.html"), fc.constant("<p>ok</p>")),
      });
      for (const { secret, wrap, before, after, page, others } of run(arb, 120, SEED + 1)) {
        const pages = { ...others, [page]: `${before}\n${wrap(secret)}\n${after}` };
        const found = findAll(pages).filter((finding) => finding.kind === "credential");
        assert.isAbove(found.length, 0, secret);
        const allowedFindings = found.map(findingToken);
        for (const mode of ["e2ee", "public"] as const) {
          const error = yield* Effect.flip(scanPages(pages, { mode, allowedFindings }));
          assert.isTrue(error.findings.some((finding) => finding.kind === "credential"));
          assert.notInclude(JSON.stringify(error.findings), secret);
          assert.isTrue(error.findings.every((finding) => finding.page in pages));
        }
      }
    }),
  );

  it.effect("plain prose with no secret or private host passes in public mode", () =>
    Effect.gen(function* () {
      const prose = fc.stringMatching(/^[A-Za-z ,.!?]{0,80}$/);
      for (const text of run(prose, 100, SEED + 2)) {
        const report = yield* scanPages({ "index.html": `<p>${text}</p>` }, { mode: "public" });
        assert.deepStrictEqual(report.allowed, []);
      }
    }),
  );
});
