import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Layer, Result, Schema } from "effect";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Audit, AuditSink, auditLine, layer, layerFromEnv } from "../src/audit.ts";
import type { AuditInput, AuditStream } from "../src/audit.ts";
import { decodeAuditWideEvent } from "../src/schemas.ts";
import { normalizeIp } from "../src/audit-rules.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const KEY = "parity-oracle-audit-key";

const WideCase = Schema.Struct({
  id: Schema.String,
  input: Schema.Struct({
    op: Schema.Literal("wide_event"),
    event: Schema.Unknown,
    actor: Schema.Unknown,
    targetType: Schema.Unknown,
    targetId: Schema.Unknown,
    outcome: Schema.String,
    detail: Schema.Unknown,
  }),
  expected: Schema.Struct({
    row: Schema.Record(Schema.String, Schema.Unknown),
    line: Schema.String,
  }),
});
const HmacCase = Schema.Struct({
  id: Schema.String,
  input: Schema.Struct({ op: Schema.Literal("hmac"), key: Schema.String, value: Schema.String }),
  expected: Schema.Struct({ hash: Schema.String }),
});
const Fixture = Schema.Struct({
  version: Schema.Finite,
  cases: Schema.Array(Schema.Union([WideCase, HmacCase])),
});
const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(Fixture));

const fixture = decodeFixture(
  readFileSync(
    join(REPO_ROOT, "tests", "fixtures", "effect_parity", "audit_wide_events.json"),
    "utf8",
  ),
);

const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const FIXED_NOW = new Date("2026-01-02T03:04:05.678Z");
const RUN_ID = "0123456789abcdef0123456789abcdef";

interface Captured {
  readonly stream: AuditStream;
  readonly line: string;
}

const harness = (key: string | undefined, release = "0.6.0") => {
  const lines: Array<Captured> = [];
  const sink = Layer.succeed(
    AuditSink,
    AuditSink.of({
      write: (stream, line) =>
        Effect.sync(() => {
          lines.push({ stream, line });
        }),
    }),
  );
  const audit = layer({ release, hmacKey: key, now: () => FIXED_NOW, runId: () => RUN_ID }).pipe(
    Layer.provide(sink),
  );
  return { lines, audit };
};

const mask = (row: Readonly<Record<string, unknown>>): Record<string, unknown> => ({
  ...row,
  run_id: "<run_id>",
  started_at: "<started_at>",
  release: "<release>",
});

const wide = fixture.cases.filter((c) => c.input.op === "wide_event");
const hmacs = fixture.cases.filter((c) => c.input.op === "hmac");

describe("audit wide event parity", () => {
  it("has the expected corpus size", () => {
    assert.strictEqual(wide.length, 19);
    assert.strictEqual(hmacs.length, 16);
  });

  for (const testCase of fixture.cases) {
    if (testCase.input.op === "hmac") {
      const { input, expected } = testCase as typeof HmacCase.Type;
      it(`hashes like Python for ${testCase.id}`, () =>
        Effect.gen(function* () {
          const { audit } = harness(input.key);
          const service = yield* Audit.pipe(Effect.provide(audit));
          assert.strictEqual(service.hash(input.value), expected.hash);
          assert.strictEqual(
            createHmac("sha256", input.key).update(input.value, "utf8").digest("hex").slice(0, 16),
            expected.hash,
          );
        }).pipe(Effect.runPromise));
    } else {
      const { input, expected } = testCase as typeof WideCase.Type;
      it(`matches Python for ${testCase.id}`, () =>
        Effect.gen(function* () {
          const { audit, lines } = harness(KEY);
          const call: AuditInput = {
            event: input.event,
            actor: input.actor as AuditInput["actor"],
            targetType: input.targetType,
            targetId: input.targetId,
            outcome: input.outcome,
            detail: input.detail,
          };
          const service = yield* Audit.pipe(Effect.provide(audit));
          const row = yield* service.emit(call);
          assert.deepStrictEqual(mask(row), expected.row);
          const written = lines[0];
          assert.isDefined(written);
          assert.strictEqual(written?.stream, row.outcome === "success" ? "stdout" : "stderr");
          assert.strictEqual(
            written?.line
              .replace(RUN_ID, "<run_id>")
              .replace("2026-01-02T03:04:05.678Z", "<started_at>")
              .replace('"release":"0.6.0"', '"release":"<release>"'),
            expected.line,
          );
          assert.isFalse(written?.line.startsWith("<3>"));
          assert.strictEqual(auditLine(row), written?.line);
        }).pipe(Effect.runPromise));
    }
  }
});

describe("audit behaviour", () => {
  const run = <A>(effect: Effect.Effect<A, never, Audit>, options = harness(KEY)) =>
    Effect.runPromise(Effect.provide(effect, options.audit));

  it("routes error rows to stderr and success rows to stdout", async () => {
    const options = harness(KEY);
    await run(
      Effect.gen(function* () {
        const audit = yield* Audit;
        yield* audit.emit({ event: "draft.upload", outcome: "success", targetId: "abc123" });
        yield* audit.emit({ event: "auth.login", outcome: "denied", detail: { method: "oidc" } });
        yield* audit.emit({ event: "auth.login", outcome: "failure" });
      }),
      options,
    );
    assert.deepStrictEqual(
      options.lines.map((entry) => entry.stream),
      ["stdout", "stderr", "stderr"],
    );
    const denied = decodeLine(options.lines[1]?.line ?? "{}");
    assert.strictEqual(denied["error_type"], "denied");
    assert.strictEqual(denied["actor_kind"], "anonymous");
    const failed = decodeLine(options.lines[2]?.line ?? "{}");
    assert.strictEqual(failed["error_type"], "failure");
  });

  it("writes sorted compact JSON with the event name and version", async () => {
    const options = harness(KEY);
    await run(
      Effect.flatMap(Audit, (audit) =>
        audit.emit({ event: "draft.view", outcome: "success", detail: { count: 3 } }),
      ),
      options,
    );
    const line = options.lines[0]?.line ?? "";
    assert.include(line, '"event":"tailplan.draft.view"');
    assert.include(line, '"event_version":1');
    assert.notInclude(line, ": ");
    const keys = Object.keys(decodeLine(line));
    assert.deepStrictEqual(keys, [...keys].sort());
  });

  it("replaces a leaky row with the invalid-audit fallback", async () => {
    const options = harness(KEY);
    const rows = await run(
      Effect.gen(function* () {
        const audit = yield* Audit;
        // A list value for an enum set raises in Python, so the row falls back.
        const a = yield* audit.emit({
          event: "ui.apply",
          outcome: "success",
          detail: { uiTheme: ["x"] },
        });
        return [a];
      }),
      options,
    );
    assert.strictEqual(rows[0]?.event, "tailplan.audit.invalid");
    assert.strictEqual(options.lines[0]?.stream, "stderr");
  });

  it("never lets an at sign or a secret shape into a row", () => {
    const base = {
      event: "tailplan.x",
      event_version: 1,
      run_id: RUN_ID,
      started_at: "2026-01-02T03:04:05.678Z",
      duration_ms: 0,
      outcome: "success",
      error_type: "",
      release: "0.6.0",
      actor_hash: "",
      actor_kind: "anonymous",
      target_type: "draft",
      target_id: "abc",
    };
    const ok = decodeAuditWideEvent(base);
    assert.isTrue(Result.isSuccess(ok));
    for (const bad of [
      { ...base, workspace: "a@b" },
      { ...base, release: "Bearer abcdefgh1234" },
      { ...base, target_id: "ghp_abcdefghijklmnopqrstuv" },
      { ...base, extra: "x" },
      { ...base, api_key: "x" },
      { ...base, duration_ms: -1 },
      { ...base, outcome: "error" },
      { ...base, event: "other.x" },
      { ...base, target_type: "principal", target_id: "abc" },
      { ...base, "client.address": "fe80::1%eth0" },
    ]) {
      assert.isTrue(Result.isFailure(decodeAuditWideEvent(bad)), JSON.stringify(bad));
    }
  });

  it("reads the HMAC key from the environment", async () => {
    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
    const hashWith = (environ: Record<string, string>) =>
      Effect.runPromise(
        Effect.map(Audit, (audit) => audit.hash("account:local")).pipe(
          Effect.provide(layerFromEnv("1.2.3", environ).pipe(Layer.provide(sink))),
        ),
      );
    const expected = createHmac("sha256", KEY).update("account:local").digest("hex").slice(0, 16);
    assert.strictEqual(await hashWith({ PRESSBED_AUDIT_HMAC_KEY: KEY }), expected);
    assert.strictEqual(await hashWith({ TAILPLAN_AUDIT_HMAC_KEY: `  ${KEY}  ` }), expected);
  });

  it("fails at start-up when the two key names disagree", async () => {
    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
    const exit = await Effect.runPromiseExit(
      Effect.map(Audit, (audit) => audit.hash("x")).pipe(
        Effect.provide(
          layerFromEnv("1.2.3", {
            PRESSBED_AUDIT_HMAC_KEY: "one",
            TAILPLAN_AUDIT_HMAC_KEY: "two",
          }).pipe(Layer.provide(sink)),
        ),
      ),
    );
    assert.isTrue(Exit.isFailure(exit));
  });

  it("uses a random key per layer when none is set", async () => {
    const hashOf = async () => {
      const options = harness(undefined);
      return run(
        Effect.map(Audit, (audit) => audit.hash("x")),
        options,
      );
    };
    assert.notStrictEqual(await hashOf(), await hashOf());
  });
});

describe("normalizeIp", () => {
  it("prints addresses like Python's ipaddress", () => {
    assert.strictEqual(normalizeIp("10.0.0.1"), "10.0.0.1");
    assert.strictEqual(normalizeIp("2001:DB8:0:0:0:0:0:1"), "2001:db8::1");
    assert.strictEqual(normalizeIp("::1"), "::1");
    assert.strictEqual(normalizeIp("::"), "::");
    assert.strictEqual(normalizeIp("::ffff:1.2.3.4"), "::ffff:1.2.3.4");
    assert.strictEqual(normalizeIp("1:0:0:2:0:0:0:3"), "1:0:0:2::3");
    assert.strictEqual(normalizeIp("1:2:3:4:5:6:7:8"), "1:2:3:4:5:6:7:8");
    assert.strictEqual(normalizeIp("fe80::1%eth0"), undefined);
    assert.strictEqual(normalizeIp("not an ip"), undefined);
    assert.strictEqual(normalizeIp(4), undefined);
  });
});
