/**
 * The operations the Pressbed server uses: per-share hosts, draft fields, `revokeByDraft`,
 * rollback on interruption, the monthly deploy counter and the key helpers.
 */
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Predicate } from "effect";
import { HttpClient } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  derivePublicKeyFromPrivate,
  generateEd25519KeyPair,
  kidOfPublicKey,
  sha256Hex,
  signBytes,
  verifyBytes,
  utf8,
} from "../src/crypto.ts";
import { prepareSources } from "../src/html-prep.ts";
import type { PreparedDoc } from "../src/html-prep.ts";
import {
  countersPath,
  deployBudgetLeft,
  incrementMonthlyDeploys,
  monthlyDeploysOf,
  readCounters,
  readLedger,
} from "../src/ledger.ts";
import { liveUrlOf, publishE2ee, publishPublic, revokeByDraft, sweep } from "../src/ops.ts";
import type { Ops } from "../src/ops.ts";
import { DEFAULT_RULES } from "../src/scanner.ts";
import { REVOKED_HTML, planSite } from "../src/site-builder.ts";
import type { PublicConfig } from "../src/schema.ts";
import { FakePages } from "./fake-pages.ts";

const setup = Effect.gen(function* () {
  const keys = yield* generateEd25519KeyPair("k1");
  const config: PublicConfig = {
    hosts: { s: "s.example.test", share: "share.example.test" },
    publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }],
  };
  const stateDir = join(mkdtempSync(join(tmpdir(), "pb-ops-server-")), "state");
  const fake = new FakePages();
  const clock = { now: new Date("2026-12-01T00:00:00.000Z") };
  const ops: Ops = {
    config,
    stateDir,
    target: {
      apiBase: "https://api.test/client/v4",
      accountId: "acct",
      project: "proj",
      token: "tok",
    },
    now: () => clock.now,
    pages: { pollMs: 1 },
  };
  const signer = { kid: keys.kid, privateKeyPem: keys.privateKeyPem };
  const provide = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    effect.pipe(Effect.provideService(HttpClient.HttpClient, fake.client));
  return { ops, fake, clock, signer, provide, stateDir, config, keys };
});

const page = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Doc</title></head><body>${body}</body></html>`;
const doc = (body = "<p>hello</p>", title = "My Doc"): PreparedDoc => ({
  entry: "index.html",
  pages: { "index.html": page(body) },
  externalLinks: [],
  title,
});

describe("hosts", () => {
  it.effect("serves an e2ee share from the share host when asked, with its own card", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const share = yield* provide(
        publishE2ee(ops, {
          doc: doc(),
          ttl: "14d",
          signer,
          rules: DEFAULT_RULES,
          hostKey: "share",
          passphrase: "correct horse",
          draftId: "d1",
          draftVersion: 3,
          createdByAccountId: "acct-1",
        }),
      );
      expect(share.url).toBe(`https://share.example.test/s/${share.shareId}`);
      expect(share.hostKey).toBe("share");
      const entry = (yield* readLedger(stateDir)).entries[0];
      expect(entry).toMatchObject({
        hostKey: "share",
        hasPassphrase: true,
        draftId: "d1",
        draftVersion: 3,
        createdByAccountId: "acct-1",
      });
      expect(JSON.stringify(entry)).not.toContain("correct horse");
      const html = fake.latest(`s/${share.shareId}.html`) ?? "";
      expect(html).toContain("https://share.example.test/assets/encrypted-preview-share.png");
      expect(fake.latest("assets/encrypted-preview.png")).toBeDefined();
      expect(fake.latest("assets/encrypted-preview-share.png")).toBeDefined();
      expect(entry === undefined ? "" : liveUrlOf(ops.config, entry)).toBe(share.url);
    }),
  );

  it.effect("defaults e2ee to the s host and public to the share host", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide } = yield* setup;
      const sealed = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "14d", signer, rules: DEFAULT_RULES }),
      );
      expect(sealed.url).toBe(`https://s.example.test/s/${sealed.shareId}`);
      expect(fake.latest(`s/${sealed.shareId}.html`)).toContain(
        "https://s.example.test/assets/encrypted-preview.png",
      );
      const open = yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "14d",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      expect(open.url.startsWith("https://share.example.test/p/")).toBe(true);
      const onS = yield* provide(
        publishPublic(ops, {
          doc: doc("<p>two</p>", "Other"),
          ttl: "14d",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
          hostKey: "s",
        }),
      );
      expect(onS.url.startsWith("https://s.example.test/p/")).toBe(true);
    }),
  );

  it.effect("emits one preview card when both hosts are the same", () =>
    Effect.gen(function* () {
      const { config } = yield* setup;
      const files = yield* planSite({
        config: { ...config, hosts: { s: "one.test", share: "one.test" } },
        ledger: { version: 1, entries: [] },
        envelopes: {},
        publicBundles: {},
      });
      expect(files.has("assets/encrypted-preview.png")).toBe(true);
      expect(files.has("assets/encrypted-preview-share.png")).toBe(false);
    }),
  );
});

describe("drafts", () => {
  it.effect("refuses to replace a slug that belongs to another draft", () =>
    Effect.gen(function* () {
      const { ops, signer, provide } = yield* setup;
      const first = yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "14d",
          slug: "plan",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
          draftId: "d1",
        }),
      );
      expect(first.version).toBe(1);
      const refused = yield* Effect.flip(
        provide(
          publishPublic(ops, {
            doc: doc("<p>b</p>"),
            ttl: "14d",
            slug: "plan",
            replace: true,
            signer,
            rules: DEFAULT_RULES,
            draftId: "d2",
            expectedDraftId: "d2",
          }),
        ),
      );
      expect(Predicate.isTagged(refused, "UsageError")).toBe(true);
      const replaced = yield* provide(
        publishPublic(ops, {
          doc: doc("<p>c</p>"),
          ttl: "14d",
          slug: "plan",
          replace: true,
          signer,
          rules: DEFAULT_RULES,
          draftId: "d1",
          expectedDraftId: "d1",
          draftVersion: 2,
        }),
      );
      expect(replaced.version).toBe(2);
    }),
  );

  it.effect("revokes every active share of one draft with a single deployment", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const a = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "14d", signer, rules: DEFAULT_RULES, draftId: "d1" }),
      );
      const b = yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "14d",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
          draftId: "d1",
        }),
      );
      const other = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "14d", signer, rules: DEFAULT_RULES, draftId: "d2" }),
      );
      const posts = fake.posts;
      const result = yield* provide(revokeByDraft(ops, "d1"));
      expect(fake.posts).toBe(posts + 1);
      expect(result.shares.map((item) => item.status)).toEqual(["tombstoned", "tombstoned"]);
      expect(fake.latest(`s/${a.shareId}.html`)).toBe(REVOKED_HTML);
      expect(fake.latest(`p/${b.slug}/index.html`)).toBe(REVOKED_HTML);
      expect(fake.latest(`s/${other.shareId}.html`)).toContain("pb-envelope");
      const ledger = yield* readLedger(stateDir);
      expect(ledger.entries.find((entry) => entry.shareId === other.shareId)?.status).toBe(
        "active",
      );
      expect(readdirSync(join(stateDir, "envelopes"))).toHaveLength(1);
      // Nothing is left to revoke: no new deployment.
      yield* provide(revokeByDraft(ops, "d1"));
      expect(fake.posts).toBe(posts + 1);
    }),
  );
});

describe("rollback", () => {
  it.effect("keeps a share as revoking when the publish is interrupted during the upload", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, stateDir } = yield* setup;
      const reached = yield* Deferred.make<void>();
      const hanging = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url: URL) =>
        request.method === "POST" && url.pathname.endsWith("/deployments")
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
          : fake.client.execute(request),
      );
      const fiber = yield* Effect.forkChild(
        publishE2ee(ops, { doc: doc(), ttl: "14d", signer, rules: DEFAULT_RULES }).pipe(
          Effect.provideService(HttpClient.HttpClient, hanging),
        ),
      );
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber);
      const entries = (yield* readLedger(stateDir)).entries;
      expect(entries).toHaveLength(1);
      expect(entries[0]?.status).toBe("revoking");
      expect(readdirSync(join(stateDir, "envelopes"))).toEqual([]);
    }),
  );
});

describe("counters", () => {
  it.effect("reads an old counters file and counts deploys per UTC month", () =>
    Effect.gen(function* () {
      const { stateDir, ops, signer, provide } = yield* setup;
      // Make the state folder through a publish, then plant an old-format counters file.
      yield* provide(publishE2ee(ops, { doc: doc(), ttl: "14d", signer, rules: DEFAULT_RULES }));
      writeFileSync(countersPath(stateDir), '{"expiredSweptTotal":0}\n', { mode: 0o600 });
      const old = yield* readCounters(stateDir);
      expect(old).toEqual({ expiredSweptTotal: 0 });
      const dec = new Date("2026-12-31T23:59:59.000Z");
      expect(monthlyDeploysOf(old, dec)).toBe(0);
      expect(yield* incrementMonthlyDeploys(stateDir, dec)).toBe(1);
      expect(yield* incrementMonthlyDeploys(stateDir, dec)).toBe(2);
      const counted = yield* readCounters(stateDir);
      expect(counted).toEqual({ expiredSweptTotal: 0, deployMonth: "2026-12", monthlyDeploys: 2 });
      expect(deployBudgetLeft(counted, dec, 2)).toBe(false);
      expect(deployBudgetLeft(counted, dec, 3)).toBe(true);
      const jan = new Date("2027-01-01T00:00:00.000Z");
      expect(monthlyDeploysOf(counted, jan)).toBe(0);
      expect(yield* incrementMonthlyDeploys(stateDir, jan)).toBe(1);
      // A sweep keeps the monthly fields.
      yield* provide(sweep(ops));
      expect((yield* readCounters(stateDir)).deployMonth).toBe("2027-01");
    }),
  );
});

describe("keys", () => {
  it.effect("derives the public key and kid from a PEM or a base64 DER private key", () =>
    Effect.gen(function* () {
      const pair = yield* generateEd25519KeyPair("x");
      const fromPem = yield* derivePublicKeyFromPrivate(pair.privateKeyPem);
      expect(fromPem.publicKey).toBe(pair.publicKey);
      expect(fromPem.kid).toBe(`pb-${sha256Hex(pair.publicKey).slice(0, 8)}`);
      expect(fromPem.kid).toBe(kidOfPublicKey(pair.publicKey));
      expect(fromPem.kid).toMatch(/^pb-[0-9a-f]{8}$/u);
      const body = pair.privateKeyPem.replace(/-----[A-Z ]+-----/gu, "").replace(/\s+/gu, "");
      const der64 = yield* derivePublicKeyFromPrivate(body);
      const derUrl = yield* derivePublicKeyFromPrivate(
        Buffer.from(body, "base64").toString("base64url"),
      );
      expect(der64).toEqual(fromPem);
      expect(derUrl).toEqual(fromPem);
      // A base64 DER key signs as well as the PEM.
      const signature = yield* signBytes(utf8("hi"), { kid: fromPem.kid, privateKeyPem: body });
      expect(yield* verifyBytes(utf8("hi"), signature, pair.publicKey)).toBe(true);
      const bad = yield* Effect.flip(derivePublicKeyFromPrivate("not a key!"));
      expect(bad.reason).toBe("key");
    }),
  );
});

describe("prepareSources", () => {
  it.effect("uses titleOverride in place of the first page title", () =>
    Effect.gen(function* () {
      const sources = [{ path: "index.html", content: page("<p>x</p>") }];
      const plain = yield* prepareSources(sources);
      expect(plain.title).toBe("Doc");
      const named = yield* prepareSources(sources, { titleOverride: "Draft Title" });
      expect(named.title).toBe("Draft Title");
    }),
  );
});
