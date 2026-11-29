/** Shared test helpers: temp folders, audit capture, a Store layer, and the Python oracle. */
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Schema, type Scope } from "effect";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Audit, AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { Store } from "../../src/store/store.ts";

export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const ORACLE = join(import.meta.dirname, "py_store_oracle.py");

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

const OracleJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeOracle = Schema.decodeUnknownSync(OracleJson);

/** Run one mode of the Python oracle and parse its JSON output. */
export const python = (
  mode: string,
  dataDir: string,
  args: unknown = {},
): Record<string, unknown> =>
  decodeOracle(
    execFileSync("python3", [ORACLE, REPO_ROOT, mode, dataDir], {
      encoding: "utf8",
      input: JSON.stringify(args),
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
