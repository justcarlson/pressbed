import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encryptEnvelope,
  generateDocKey,
  generateEd25519KeyPair,
  generateShareId,
} from "../src/crypto.ts";
import {
  atomicWrite,
  defaultStateDir,
  readBundlesFor,
  readCounters,
  readEnvelope,
  readEnvelopesFor,
  readLedger,
  removeEnvelope,
  removePublicBundle,
  renderMetrics,
  upsertEntry,
  writeCounters,
  writeEnvelope,
  writeLedger,
  writeMetricsFile,
  writePublicBundle,
  removeEntry,
} from "../src/ledger.ts";
import type { Ledger, LedgerEntry } from "../src/schema.ts";

const mode = (path: string): number => statSync(path).mode & 0o777;
const temp = (): string => join(mkdtempSync(join(tmpdir(), "pb-ledger-")), "state");

const entry = (shareId: string, overrides: Partial<LedgerEntry> = {}): LedgerEntry => ({
  shareId,
  mode: "e2ee",
  canonicalPath: `s/${shareId}`,
  manifestPaths: [`s/${shareId}.html`],
  status: "active",
  version: 1,
  publishedAt: "2026-12-01T00:00:00.000Z",
  expiresAt: null,
  deploymentIds: [],
  manifestSha256: "0".repeat(64),
  kid: "k1",
  ...overrides,
});

describe("ledger", () => {
  it("picks the default state folder from the environment", () => {
    expect(defaultStateDir({ PRESSBED_PUBLIC_STATE_DIR: "/x/y" })).toBe("/x/y");
    expect(defaultStateDir({ XDG_STATE_HOME: "/xdg", HOME: "/h" })).toBe("/xdg/pressbed-public");
    expect(defaultStateDir({ HOME: "/h" })).toBe("/h/.local/state/pressbed-public");
  });

  it.effect("writes the ledger atomically with mode 0600 in a 0700 folder, and reads it back", () =>
    Effect.gen(function* () {
      const dir = temp();
      expect((yield* readLedger(dir)).entries).toEqual([]);
      const id = generateShareId();
      const ledger: Ledger = { version: 1, entries: [entry(id)] };
      yield* writeLedger(dir, ledger);
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, "ledger.json"))).toBe(0o600);
      expect(yield* readLedger(dir)).toEqual(ledger);
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      // The ledger has no place for a key or a passphrase.
      const text = readFileSync(join(dir, "ledger.json"), "utf8");
      expect(text).not.toMatch(/docKey|passphrase|K_doc|"k":/u);
    }),
  );

  it.effect("fails closed on a corrupt ledger and leaves it alone", () =>
    Effect.gen(function* () {
      const dir = temp();
      yield* writeLedger(dir, { version: 1, entries: [] });
      writeFileSync(join(dir, "ledger.json"), "{nope");
      const failure = yield* Effect.flip(readLedger(dir));
      expect(failure.message).toContain("not valid");
      expect(readFileSync(join(dir, "ledger.json"), "utf8")).toBe("{nope");
    }),
  );

  it("upserts and removes entries without side effects", () => {
    const a = generateShareId();
    const base: Ledger = { version: 1, entries: [entry(a)] };
    const next = upsertEntry(base, entry(a, { status: "revoking" }));
    expect(next.entries).toHaveLength(1);
    expect(next.entries[0]?.status).toBe("revoking");
    expect(base.entries[0]?.status).toBe("active");
    expect(removeEntry(next, a).entries).toEqual([]);
  });

  it.effect("stores counters, envelopes and bundles with private modes", () =>
    Effect.gen(function* () {
      const dir = temp();
      expect((yield* readCounters(dir)).expiredSweptTotal).toBe(0);
      yield* writeCounters(dir, { expiredSweptTotal: 4 });
      expect((yield* readCounters(dir)).expiredSweptTotal).toBe(4);

      const keys = yield* generateEd25519KeyPair("k1");
      const shareId = generateShareId();
      const envelope = yield* encryptEnvelope({
        archive: {
          format: "pb-archive-v1",
          entry: "index.html",
          pages: { "index.html": "<p>x</p>" },
          externalLinks: [],
        },
        shareId,
        docKey: generateDocKey(),
        pad: false,
        expiresAt: null,
        publishedAt: "2026-12-01T00:00:00.000Z",
        signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
      });
      yield* writeEnvelope(dir, envelope);
      expect(mode(join(dir, "envelopes", `${shareId}.json`))).toBe(0o600);
      expect(mode(join(dir, "envelopes"))).toBe(0o700);
      expect(yield* readEnvelope(dir, shareId)).toEqual(envelope);
      expect(yield* readEnvelope(dir, generateShareId())).toBeUndefined();
      const envelopes = yield* readEnvelopesFor(dir, { version: 1, entries: [entry(shareId)] });
      expect(Object.keys(envelopes)).toEqual([shareId]);
      const none = yield* readEnvelopesFor(dir, {
        version: 1,
        entries: [entry(shareId, { status: "tombstoned" })],
      });
      expect(none).toEqual({});
      yield* removeEnvelope(dir, shareId);
      expect(yield* readEnvelope(dir, shareId)).toBeUndefined();

      const id2 = generateShareId();
      yield* writePublicBundle(dir, "my-doc", {
        "index.html": "<p>hi</p>",
        "sub/preview.png": Uint8Array.from([1, 2, 3]),
      });
      expect(mode(join(dir, "public", "my-doc", "index.html"))).toBe(0o600);
      const ledger: Ledger = {
        version: 1,
        entries: [entry(id2, { mode: "public", slug: "my-doc", canonicalPath: "p/my-doc/" })],
      };
      const bundles = yield* readBundlesFor(dir, ledger);
      expect(bundles["my-doc"]?.["index.html"]).toBe("<p>hi</p>");
      expect(bundles["my-doc"]?.["sub/preview.png"]).toEqual(Uint8Array.from([1, 2, 3]));
      yield* writePublicBundle(dir, "my-doc", { "index.html": "<p>new</p>" });
      expect((yield* readBundlesFor(dir, ledger))["my-doc"]).toEqual({
        "index.html": "<p>new</p>",
      });
      yield* removePublicBundle(dir, "my-doc");
      expect(yield* readBundlesFor(dir, ledger)).toEqual({});
    }),
  );

  it.effect("rejects an unsafe share id, slug or bundle path", () =>
    Effect.gen(function* () {
      const dir = temp();
      expect((yield* Effect.flip(readEnvelope(dir, "../../etc/passwd"))).message).toContain(
        "share id",
      );
      expect((yield* Effect.flip(removePublicBundle(dir, "../x"))).message).toContain("slug");
      expect(
        (yield* Effect.flip(writePublicBundle(dir, "ok", { "../evil.html": "x" }))).message,
      ).toContain("path");
      expect(
        (yield* Effect.flip(writePublicBundle(dir, "ok", { "/abs.html": "x" }))).message,
      ).toContain("path");
    }),
  );

  it.effect("writes a file in one step with the requested mode", () =>
    Effect.gen(function* () {
      const dir = temp();
      yield* atomicWrite(join(dir, "a", "b.txt"), "x", 0o640);
      expect(mode(join(dir, "a", "b.txt"))).toBe(0o640);
      expect(readdirSync(join(dir, "a"))).toEqual(["b.txt"]);
    }),
  );

  it.effect("renders the Prometheus textfile from counts only", () =>
    Effect.gen(function* () {
      const id = generateShareId();
      const ledger: Ledger = {
        version: 1,
        entries: [
          entry(id),
          entry(generateShareId(), { status: "revoking" }),
          entry(generateShareId(), { status: "tombstoned" }),
          entry(generateShareId()),
        ],
      };
      const text = renderMetrics({
        success: true,
        timestampSeconds: 1_700_000_000.9,
        ledger,
        expiredSweptTotal: 7,
      });
      expect(text).toContain("pressbed_public_sweep_success 1\n");
      expect(text).toContain("pressbed_public_sweep_timestamp_seconds 1700000000\n");
      expect(text).toContain("pressbed_public_active_shares 2\n");
      expect(text).toContain("pressbed_public_tombstones 2\n");
      expect(text).toContain("pressbed_public_expired_swept_total 7\n");
      expect(text).toContain("# TYPE pressbed_public_expired_swept_total counter");
      expect(text).not.toContain(id);
      const dir = temp();
      const file = join(dir, "metrics", "pressbed.prom");
      yield* writeMetricsFile(file, {
        success: false,
        timestampSeconds: 5,
        ledger,
        expiredSweptTotal: 0,
      });
      expect(readFileSync(file, "utf8")).toContain("pressbed_public_sweep_success 0\n");
      const custom = renderMetrics({
        success: true,
        timestampSeconds: 1,
        ledger,
        expiredSweptTotal: 0,
        prefix: "fleet_share_",
      });
      expect(custom).toContain("fleet_share_sweep_success 1\n");
      expect(custom).toContain("# TYPE fleet_share_tombstones gauge");
      expect(custom).not.toContain("pressbed_public_");
      expect(readdirSync(join(dir, "metrics"))).toEqual(["pressbed.prom"]);
    }),
  );
});
