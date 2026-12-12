import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { HttpClient } from "effect/http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519KeyPair } from "../src/crypto.ts";
import type { PreparedDoc } from "../src/html-prep.ts";
import { readLedger } from "../src/ledger.ts";
import {
  exportCapsule,
  listShares,
  publishE2ee,
  publishPublic,
  revoke,
  slugify,
  sweep,
} from "../src/ops.ts";
import type { Ops } from "../src/ops.ts";
import { listDeployments } from "../src/pages-client.ts";
import { DEFAULT_RULES } from "../src/scanner.ts";
import { REVOKED_HTML } from "../src/site-builder.ts";
import type { PublicConfig } from "../src/schema.ts";
import { FakePages } from "./fake-pages.ts";

const decoder = new TextDecoder();
const DAY = 86_400_000;

const setup = Effect.gen(function* () {
  const keys = yield* generateEd25519KeyPair("k1");
  const config: PublicConfig = {
    hosts: { s: "s.example.test", share: "share.example.test" },
    publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }],
  };
  const stateDir = join(mkdtempSync(join(tmpdir(), "pb-ops-")), "state");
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
  return { ops, fake, clock, signer, provide, stateDir, config };
});

const page = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Doc</title></head><body>${body}</body></html>`;
const doc = (body = "<p>hello</p>"): PreparedDoc => ({
  entry: "index.html",
  pages: { "index.html": page(body) },
  externalLinks: [],
  title: "My Doc",
});

const allText = (dir: string): string => {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(readFileSync(full, "latin1"));
    }
  };
  walk(dir);
  return out.join("\n");
};

describe("slugify", () => {
  it("makes a valid slug from any title", () => {
    expect(slugify("Hello, World! 2026")).toBe("hello-world-2026");
    expect(slugify("   ")).toBe("doc");
    expect(slugify("Ünïcode Tïtle")).toBe("unicode-title");
    expect(slugify("a".repeat(100)).length).toBeLessThanOrEqual(40);
  });
});

describe("publishE2ee", () => {
  it.effect("seals, stores, deploys once and keeps the key out of every file", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const result = yield* provide(
        publishE2ee(ops, {
          doc: doc("<p>top secret body</p>"),
          ttl: "14d",
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      expect(result.url).toBe(`https://s.example.test/s/${result.shareId}`);
      expect(result.key).toHaveLength(43);
      expect(result.expiresAt).toBe("2026-12-15T00:00:00.000Z");
      expect(fake.posts).toBe(1);
      const shell = fake.latest(`s/${result.shareId}.html`) ?? "";
      expect(shell).toContain("pb-envelope");
      expect(shell).not.toContain("top secret body");
      expect(fake.latest("_headers")).toBeUndefined();

      const ledger = yield* readLedger(stateDir);
      expect(ledger.entries).toHaveLength(1);
      expect(ledger.entries[0]?.status).toBe("active");
      expect(ledger.entries[0]?.deploymentIds).toEqual(["dep-1"]);
      const state = allText(stateDir);
      expect(state).not.toContain(result.key);
      expect(state).not.toContain("top secret body");
      for (const blob of fake.blobs.values())
        expect(decoder.decode(blob)).not.toContain(result.key);
    }),
  );

  it.effect("blocks a credential before any state change or request", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const failure = yield* Effect.flip(
        provide(
          publishE2ee(ops, {
            doc: doc("<p>-----BEGIN PRIVATE KEY-----</p>"),
            ttl: "14d",
            signer,
            rules: DEFAULT_RULES,
          }),
        ),
      );
      expect(Predicate.isTagged(failure, "ScanBlockedError")).toBe(true);
      expect(fake.posts).toBe(0);
      expect((yield* readLedger(stateDir)).entries).toEqual([]);
    }),
  );

  it.effect("rolls the ledger and the envelope back when the deployment fails", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      fake.failDeployments = true;
      const failure = yield* Effect.flip(
        provide(publishE2ee(ops, { doc: doc(), ttl: "14d", signer, rules: DEFAULT_RULES })),
      );
      expect(Predicate.isTagged(failure, "PagesError")).toBe(true);
      expect((yield* readLedger(stateDir)).entries).toEqual([]);
      expect(readdirSync(join(stateDir, "envelopes"))).toEqual([]);
    }),
  );

  it.effect("rejects a bad TTL", () =>
    Effect.gen(function* () {
      const { ops, signer, provide } = yield* setup;
      const failure = yield* Effect.flip(
        provide(publishE2ee(ops, { doc: doc(), ttl: "365d", signer, rules: DEFAULT_RULES })),
      );
      expect(Predicate.isTagged(failure, "UsageError")).toBe(true);
    }),
  );
});

describe("publishPublic", () => {
  it.effect("publishes a signed public bundle and refuses a slug in use without --replace", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide } = yield* setup;
      const first = yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "none",
          slug: "my-doc",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      expect(first.url).toBe("https://share.example.test/p/my-doc/");
      expect(first.expiresAt).toBeNull();
      expect(fake.latest("p/my-doc/index.html")).toContain("hello");
      expect(fake.latest("p/my-doc/manifest.sig.json")).toContain('"fmt": "pb-public-v1"');
      expect(fake.sites.get("dep-1")?.has("p/my-doc/preview.png")).toBe(true);

      const clash = yield* Effect.flip(
        provide(
          publishPublic(ops, {
            doc: doc(),
            ttl: "none",
            slug: "my-doc",
            replace: false,
            signer,
            rules: DEFAULT_RULES,
          }),
        ),
      );
      expect(clash.message).toContain("--replace");

      const again = yield* provide(
        publishPublic(ops, {
          doc: doc("<p>v2</p>"),
          ttl: "none",
          slug: "my-doc",
          replace: true,
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      expect(again.shareId).toBe(first.shareId);
      expect(fake.latest("p/my-doc/index.html")).toContain("v2");
      expect((yield* readLedger(ops.stateDir)).entries[0]?.version).toBe(2);
    }),
  );

  it.effect("keeps the live version in the next deployment when a --replace deployment fails", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const publish = (body: string, slug: string, replace: boolean) =>
        provide(
          publishPublic(ops, {
            doc: doc(body),
            ttl: "none",
            slug,
            replace,
            signer,
            rules: DEFAULT_RULES,
          }),
        );
      yield* publish("<p>version one</p>", "my-doc", false);
      fake.failDeployments = true;
      const failure = yield* Effect.flip(publish("<p>version two</p>", "my-doc", true));
      expect(Predicate.isTagged(failure, "PagesError")).toBe(true);
      fake.failDeployments = false;
      // An unrelated share rebuilds the whole site from the state folder.
      yield* publish("<p>other</p>", "other-doc", false);

      expect(fake.latest("p/my-doc/index.html")).toContain("version one");
      expect(fake.latest("p/my-doc/index.html")).not.toContain("version two");
      const mine = (yield* readLedger(stateDir)).entries.find((item) => item.slug === "my-doc");
      expect(mine?.version).toBe(1);
      const manifest = fake.latest("p/my-doc/manifest.sig.json") ?? "";
      expect(createHash("sha256").update(manifest).digest("hex")).toBe(mine?.manifestSha256);
    }),
  );

  it.effect("picks a free slug when none is given", () =>
    Effect.gen(function* () {
      const { ops, signer, provide } = yield* setup;
      const a = yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "none",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      const b = yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "none",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      expect(a.slug).toBe("my-doc");
      expect(b.slug).toMatch(/^my-doc-[a-z0-9]{5}$/u);
    }),
  );

  it.effect("applies no override in Mode 2: a topology finding blocks", () =>
    Effect.gen(function* () {
      const { ops, signer, provide } = yield* setup;
      const failure = yield* Effect.flip(
        provide(
          publishPublic(ops, {
            doc: doc("<p>host example-node.tail0000.ts.net</p>"),
            ttl: "none",
            replace: false,
            signer,
            rules: DEFAULT_RULES,
          }),
        ),
      );
      expect(
        Predicate.isTagged(failure, "ScanBlockedError") ||
          Predicate.isTagged(failure, "UsageError"),
      ).toBe(true);
    }),
  );
});

describe("revoke", () => {
  it.effect("tombstones every path, deletes the old deployment and drops the key material", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const share = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "none", signer, rules: DEFAULT_RULES }),
      );
      const result = yield* provide(revoke(ops, share.shareId));
      expect(result.status).toBe("tombstoned");
      expect(fake.deletes).toEqual(["dep-1"]);
      expect(fake.latest(`s/${share.shareId}.html`)).toBe(REVOKED_HTML);
      expect(readdirSync(join(stateDir, "envelopes"))).toEqual([]);
      const entry = (yield* readLedger(stateDir)).entries[0];
      expect(entry?.status).toBe("tombstoned");
      expect(entry?.tombstoneUntil).toBe("2026-12-09T00:00:00.000Z");
      expect(entry?.deploymentIds).toEqual([]);
    }),
  );

  it.effect("revokes a public share by slug, and is idempotent", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide } = yield* setup;
      yield* provide(
        publishPublic(ops, {
          doc: doc(),
          ttl: "none",
          slug: "my-doc",
          replace: false,
          signer,
          rules: DEFAULT_RULES,
        }),
      );
      expect((yield* provide(revoke(ops, "my-doc"))).status).toBe("tombstoned");
      expect(fake.latest("p/my-doc/index.html")).toBe(REVOKED_HTML);
      expect(decoder.decode(fake.sites.get("dep-2")?.get("p/my-doc/manifest.sig.json"))).toBe(
        "revoked\n".replace("revoked\n", '{"revoked":true}\n'),
      );
      const posts = fake.posts;
      expect((yield* provide(revoke(ops, "my-doc"))).status).toBe("tombstoned");
      expect(fake.posts).toBe(posts);
    }),
  );

  it.effect("deletes a deployment that failed while it was polled and is in no entry", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide } = yield* setup;
      const a = yield* provide(
        publishE2ee(ops, { doc: doc("<p>share a</p>"), ttl: "none", signer, rules: DEFAULT_RULES }),
      );
      // dep-2 is created on the server, then reading it fails: no ledger entry names it.
      fake.failPolling = true;
      const failure = yield* Effect.flip(
        provide(
          publishE2ee(ops, {
            doc: doc("<p>share b</p>"),
            ttl: "none",
            signer,
            rules: DEFAULT_RULES,
          }),
        ),
      );
      expect(Predicate.isTagged(failure, "PagesError")).toBe(true);
      expect(fake.sites.has("dep-2")).toBe(true);
      fake.failPolling = false;

      expect((yield* provide(revoke(ops, a.shareId))).status).toBe("tombstoned");
      expect([...fake.deleted].sort()).toEqual(["dep-1", "dep-2"]);
      expect(fake.deleted.has("dep-3")).toBe(false);
    }),
  );

  it.effect("keeps a new share as revoking when its deployment failed while it was polled", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      fake.failPolling = true;
      const failure = yield* Effect.flip(
        provide(
          publishE2ee(ops, {
            doc: doc("<p>polled</p>"),
            ttl: "none",
            signer,
            rules: DEFAULT_RULES,
          }),
        ),
      );
      expect(Predicate.isTagged(failure, "PagesError")).toBe(true);
      // The server holds the deployment. The ledger still names the share, and the source is gone.
      expect(fake.sites.has("dep-1")).toBe(true);
      const kept = (yield* readLedger(stateDir)).entries;
      expect(kept).toHaveLength(1);
      expect(kept[0]?.status).toBe("revoking");
      expect(kept[0]?.manifestPaths).toHaveLength(1);
      expect(kept[0]?.deploymentIds).toEqual(["dep-1"]);
      expect(readdirSync(join(stateDir, "envelopes"))).toEqual([]);
      fake.failPolling = false;

      const swept = yield* provide(sweep(ops));
      expect(swept.pending).toBe(0);
      const done = (yield* readLedger(stateDir)).entries[0];
      expect(done?.status).toBe("tombstoned");
      expect(fake.deleted.has("dep-1")).toBe(true);
      const path = done?.manifestPaths[0] ?? "";
      expect(fake.latest(path)).toBe(REVOKED_HTML);
    }),
  );

  it.effect("revoke finishes a new share whose deployment failed while it was polled", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      fake.failPolling = true;
      yield* Effect.flip(
        provide(
          publishPublic(ops, {
            doc: doc("<p>polled public</p>"),
            ttl: "none",
            slug: "my-doc",
            replace: false,
            signer,
            rules: DEFAULT_RULES,
          }),
        ),
      );
      fake.failPolling = false;
      const kept = (yield* readLedger(stateDir)).entries[0];
      expect(kept?.status).toBe("revoking");
      expect(kept?.manifestPaths.length).toBeGreaterThan(0);
      expect((yield* provide(revoke(ops, "my-doc"))).status).toBe("tombstoned");
      expect(fake.latest("p/my-doc/index.html")).toBe(REVOKED_HTML);
      expect(fake.deleted.has("dep-1")).toBe(true);
    }),
  );

  it.effect("keeps every path of both versions when a --replace failed while it was polled", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide, stateDir } = yield* setup;
      const publish = (body: string, replace: boolean) =>
        provide(
          publishPublic(ops, {
            doc: doc(body),
            ttl: "none",
            slug: "my-doc",
            replace,
            signer,
            rules: DEFAULT_RULES,
          }),
        );
      yield* publish("<p>version one</p>", false);
      const first = (yield* readLedger(stateDir)).entries[0];
      fake.failPolling = true;
      yield* Effect.flip(publish("<p>version two</p>", true));
      fake.failPolling = false;

      const kept = (yield* readLedger(stateDir)).entries[0];
      expect(kept?.status).toBe("active");
      expect(kept?.deploymentIds).toEqual(["dep-1", "dep-2"]);
      for (const path of first?.manifestPaths ?? []) expect(kept?.manifestPaths).toContain(path);

      expect((yield* provide(revoke(ops, "my-doc"))).status).toBe("tombstoned");
      for (const path of kept?.manifestPaths ?? []) {
        const served = fake.latest(path) ?? "";
        expect(served).not.toContain("version one");
        expect(served).not.toContain("version two");
      }
      expect(fake.deleted.has("dep-1")).toBe(true);
      expect(fake.deleted.has("dep-2")).toBe(true);
    }),
  );

  it.effect("lists more than 25 deployments, 25 to a page", () =>
    Effect.gen(function* () {
      const { ops, fake, provide } = yield* setup;
      for (let index = 1; index <= 60; index++) fake.sites.set(`dep-${index}`, new Map());
      const listing = yield* provide(listDeployments(ops.target));
      expect(listing.ids).toHaveLength(60);
      expect(listing.productionId).toBe("dep-60");
    }),
  );

  it.effect("stays revoking when the deployment list cannot be read", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide } = yield* setup;
      const a = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "none", signer, rules: DEFAULT_RULES }),
      );
      fake.failListing = true;
      expect((yield* provide(revoke(ops, a.shareId))).status).toBe("revoking");
      fake.failListing = false;
      expect((yield* provide(sweep(ops))).pending).toBe(0);
    }),
  );

  it.effect("fails on an unknown ref", () =>
    Effect.gen(function* () {
      const { ops, provide } = yield* setup;
      expect((yield* Effect.flip(provide(revoke(ops, "nope")))).message).toContain("No share");
    }),
  );

  it.effect("stays revoking while the edge is warm, then finishes with no new deployment", () =>
    Effect.gen(function* () {
      const { ops, fake, clock, signer, provide, stateDir } = yield* setup;
      const share = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "none", signer, rules: DEFAULT_RULES }),
      );
      fake.warm = true;
      expect((yield* provide(revoke(ops, share.shareId))).status).toBe("revoking");
      const posts = fake.posts;
      // Still warm: a sweep neither redeploys nor completes.
      clock.now = new Date(clock.now.getTime() + 60_000);
      const stuck = yield* provide(sweep(ops));
      expect(stuck.pending).toBe(1);
      expect(fake.posts).toBe(posts);
      // The edge catches up.
      fake.warm = false;
      fake.edge = fake.sites.get(`dep-${fake.sites.size}`);
      const done = yield* provide(sweep(ops));
      expect(done.pending).toBe(0);
      expect(fake.posts).toBe(posts);
      expect((yield* readLedger(stateDir)).entries[0]?.status).toBe("tombstoned");
    }),
  );

  it.effect("stays revoking when Pages refuses to delete the old deployment", () =>
    Effect.gen(function* () {
      const { ops, fake, signer, provide } = yield* setup;
      const share = yield* provide(
        publishE2ee(ops, { doc: doc(), ttl: "none", signer, rules: DEFAULT_RULES }),
      );
      fake.refuseDelete.add("dep-1");
      expect((yield* provide(revoke(ops, share.shareId))).status).toBe("revoking");
      fake.refuseDelete.clear();
      expect((yield* provide(sweep(ops))).pending).toBe(0);
    }),
  );
});

describe("sweep", () => {
  it.effect("expires a due share, counts it, writes metrics, then drops the aged tombstone", () =>
    Effect.gen(function* () {
      const { ops, fake, clock, signer, provide, stateDir } = yield* setup;
      const keep = yield* provide(
        publishE2ee(ops, { doc: doc("<p>keep</p>"), ttl: "none", signer, rules: DEFAULT_RULES }),
      );
      const old = yield* provide(
        publishE2ee(ops, { doc: doc("<p>old</p>"), ttl: "1d", signer, rules: DEFAULT_RULES }),
      );
      const prom = join(stateDir, "..", "metrics", "pb.prom");

      const quiet = yield* provide(sweep(ops, prom));
      expect(quiet).toEqual({
        expired: 0,
        dropped: 0,
        pending: 0,
        active: 2,
        tombstones: 0,
        expiredSweptTotal: 0,
      });
      const posts = fake.posts;

      clock.now = new Date(clock.now.getTime() + 2 * DAY);
      const first = yield* provide(sweep(ops, prom));
      expect(first).toEqual({
        expired: 1,
        dropped: 0,
        pending: 0,
        active: 1,
        tombstones: 1,
        expiredSweptTotal: 1,
      });
      expect(fake.posts).toBe(posts + 1);
      expect(fake.latest(`s/${old.shareId}.html`)).toBe(REVOKED_HTML);
      expect(fake.latest(`s/${keep.shareId}.html`)).toContain("pb-envelope");
      const text = readFileSync(prom, "utf8");
      expect(text).toContain("pressbed_public_sweep_success 1");
      expect(text).toContain("pressbed_public_expired_swept_total 1");
      expect(text).toContain("pressbed_public_active_shares 1");
      const fleet = join(stateDir, "..", "metrics", "fleet.prom");
      yield* provide(sweep(ops, fleet, "fleet_share_"));
      expect(readFileSync(fleet, "utf8")).toContain("fleet_share_active_shares 1");
      expect(readFileSync(fleet, "utf8")).not.toContain("pressbed_public_");

      clock.now = new Date(clock.now.getTime() + 9 * DAY);
      const second = yield* provide(sweep(ops, prom));
      expect(second).toEqual({
        expired: 0,
        dropped: 1,
        pending: 0,
        active: 1,
        tombstones: 0,
        expiredSweptTotal: 1,
      });
      expect(fake.latest(`s/${old.shareId}.html`)).toBeUndefined();
      expect(fake.latest(`s/${keep.shareId}.html`)).toBeDefined();
      expect(readFileSync(prom, "utf8")).toContain("pressbed_public_expired_swept_total 1");
      const statuses = listShares(yield* readLedger(stateDir))
        .map((item) => item.status)
        .sort();
      expect(statuses).toEqual(["active", "dropped"]);
    }),
  );

  it.effect("writes sweep_success 0 when the deployment fails, and still fails the effect", () =>
    Effect.gen(function* () {
      const { ops, fake, clock, signer, provide, stateDir } = yield* setup;
      yield* provide(publishE2ee(ops, { doc: doc(), ttl: "1d", signer, rules: DEFAULT_RULES }));
      const prom = join(stateDir, "..", "metrics", "pb.prom");
      clock.now = new Date(clock.now.getTime() + 2 * DAY);
      fake.failDeployments = true;
      const failure = yield* Effect.flip(provide(sweep(ops, prom)));
      expect(Predicate.isTagged(failure, "PagesError")).toBe(true);
      expect(readFileSync(prom, "utf8")).toContain("pressbed_public_sweep_success 0");
      // The share is already `revoking`, so a later sweep finishes the job.
      fake.failDeployments = false;
      const retry = yield* provide(sweep(ops, prom));
      expect(retry.pending).toBe(0);
    }),
  );
});

describe("exportCapsule", () => {
  it.effect("builds an offline page with no key in it", () =>
    Effect.gen(function* () {
      const { signer, config, clock } = yield* setup;
      const capsule = yield* exportCapsule(
        { doc: doc("<p>capsule body</p>"), ttl: "7d", signer, rules: DEFAULT_RULES },
        config,
        clock.now,
      );
      expect(capsule.html).toContain("pb-envelope");
      expect(capsule.html).not.toContain("capsule body");
      expect(capsule.html).not.toContain(capsule.key);
      expect(capsule.key).toHaveLength(43);
      expect(capsule.expiresAt).toBe("2026-12-08T00:00:00.000Z");
    }),
  );
});
