/** Shared test helpers: temp folders, audit capture, a Store layer, and the committed Python-written seed folder. */
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Schema, type Scope } from "effect";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Audit, AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { Store } from "../../src/store/store.ts";

export const BASE = "http://127.0.0.1:8080";

/** A fixed instant, so rows and expiry checks are the same on every run. */
export const FIXED_NOW = Date.parse("2026-11-29T12:00:00Z");

export const page = (title: string, body: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** A fresh folder under `$TMPDIR`, removed when the scope closes. */
export const tempDir: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-store-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

export interface AuditCapture {
  readonly lines: Array<{ readonly stream: string; readonly line: string }>;
  readonly layer: Layer.Layer<Audit>;
}

export const auditCapture = (): AuditCapture => {
  const lines: Array<{ readonly stream: string; readonly line: string }> = [];
  const sink = Layer.succeed(
    AuditSink,
    AuditSink.of({
      write: (stream, line) =>
        Effect.sync(() => {
          lines.push({ stream, line });
        }),
    }),
  );
  return {
    lines,
    layer: auditLayer({ release: "test", hmacKey: "test-hmac-key" }).pipe(Layer.provide(sink)),
  };
};

/** The Store over `dataDir`, with captured audit output. */
export const storeLayer = (dataDir: string, capture: AuditCapture = auditCapture()) =>
  Store.layer(dataDir).pipe(Layer.provide(Layer.mergeAll(capture.layer, NodeServices.layer)));

const SeedInfo = Schema.Struct({
  draftId: Schema.String,
  docsId: Schema.String,
  otherId: Schema.String,
  alphaV1Sha: Schema.String,
  alphaV2Sha: Schema.String,
  key: Schema.Struct({ token: Schema.String }),
  session: Schema.String,
  device: Schema.Struct({ deviceCode: Schema.String, userCode: Schema.String }),
  connect: Schema.Unknown,
  seededAtMs: Schema.Finite,
});
export type Seed = typeof SeedInfo.Type;
const decodeSeed = Schema.decodeUnknownSync(Schema.fromJsonString(SeedInfo));

const SEED_DIR = join(import.meta.dirname, "..", "fixtures", "seed");

/**
 * Copy the committed data folder that the retired Python server wrote (at tag `pre-prune-2026-12`)
 * to `dataDir`. It holds three drafts, grants, a key, a session, a device code and an audit row.
 * Their ids and secrets are in the returned seed. Set `TestClock` to `seededAtMs` plus a little,
 * so that none of them has expired.
 */
export const copySeed = (dataDir: string): Seed => {
  cpSync(join(SEED_DIR, "data"), dataDir, { recursive: true });
  return decodeSeed(readFileSync(join(SEED_DIR, "seed.json"), "utf8"));
};
