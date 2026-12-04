/**
 * Every audit detail key must exist in all three places that handle it: the `detailOf` mapping,
 * the `AuditWideEvent` schema and its `auditRowProblem` rule. A key that misses the schema makes
 * the whole row fall back to `tailplan.audit.invalid`, so the event is lost without an error.
 * The `Record` type below fails `pnpm run typecheck` when a key has no case.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { Audit, AuditSink, layer } from "../src/audit.ts";
import { AUDIT_DETAIL_KEYS, HEX16_RE, uiThemes, uiViz } from "../src/audit-rules.ts";
import {
  AuditWideEvent,
  GRANT_TYPES,
  VISIBILITIES,
  WORKSPACE_ROLES,
  decodeAuditWideEvent,
} from "../src/schemas.ts";

type DetailKey = (typeof AUDIT_DETAIL_KEYS)[number];

interface KeyCase {
  /** A `detail` that the server passes to `audit.event` for this key. */
  readonly detail: Record<string, unknown>;
  /** The row value must satisfy this. */
  readonly kept: (value: unknown) => boolean;
  /** A value of the right JSON type that the row must still reject. */
  readonly bad: unknown;
}

const first = <T>(values: Iterable<T>): T | undefined => values[Symbol.iterator]().next().value;

const CASES: Record<DetailKey, KeyCase> = {
  "client.address": {
    detail: { sourceIp: "203.0.113.9" },
    kept: (v) => v === "203.0.113.9",
    bad: "not-an-ip",
  },
  auth_method: { detail: { method: "oidc" }, kept: (v) => v === "oidc", bad: "zzz" },
  reason: { detail: { reason: "state" }, kept: (v) => v === "state", bad: "zzz" },
  action: { detail: { action: "delete" }, kept: (v) => v === "delete", bad: "zzz" },
  created: { detail: { created: true }, kept: (v) => v === true, bad: "yes" },
  draft_version: { detail: { version: 3 }, kept: (v) => v === 3, bad: -1 },
  visibility: {
    detail: { visibility: VISIBILITIES[0] },
    kept: (v) => v === VISIBILITIES[0],
    bad: "zzz",
  },
  workspace: { detail: { workspace: "ws1" }, kept: (v) => v === "ws1", bad: "a@b" },
  grant_count: { detail: { grants: [1, 2] }, kept: (v) => v === 2, bad: -1 },
  grant_type: {
    detail: { type: GRANT_TYPES[0] },
    kept: (v) => v === GRANT_TYPES[0],
    bad: "zzz",
  },
  grant_role: {
    detail: { role: WORKSPACE_ROLES[0] },
    kept: (v) => v === WORKSPACE_ROLES[0],
    bad: "zzz",
  },
  grant_hash: {
    detail: { value: "someone" },
    kept: (v) => typeof v === "string" && HEX16_RE.test(v),
    bad: "xyz",
  },
  session_count: { detail: { sessions: 2 }, kept: (v) => v === 2, bad: -1 },
  item_count: { detail: { count: 5 }, kept: (v) => v === 5, bad: -1 },
  ui_version: { detail: { uiVersion: "1.2.3" }, kept: (v) => v === "1.2.3", bad: "x" },
  ui_theme: {
    detail: { uiTheme: first(uiThemes()) },
    kept: (v) => v === first(uiThemes()),
    bad: "no-such-theme",
  },
  ui_accent: { detail: { uiAccent: "seed" }, kept: (v) => v === "seed", bad: "no-such-accent" },
  ui_viz: {
    detail: { uiViz: first(uiViz()) },
    kept: (v) => v === first(uiViz()),
    bad: "no-such-viz",
  },
  ui_css_bytes: { detail: { uiCssBytes: 10 }, kept: (v) => v === 10, bad: -1 },
  custom_css_bytes: { detail: { customCssBytes: 20 }, kept: (v) => v === 20, bad: -1 },
  has_dark_mode: { detail: { hasDarkMode: false }, kept: (v) => v === false, bad: "yes" },
};

const BASE_KEYS = [
  "event",
  "event_version",
  "run_id",
  "started_at",
  "duration_ms",
  "outcome",
  "error_type",
  "release",
  "actor_hash",
  "actor_kind",
  "target_type",
  "target_id",
];

const BASE_ROW = {
  event: "tailplan.x",
  event_version: 1,
  run_id: "0123456789abcdef0123456789abcdef",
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

const auditLayer = layer({ release: "0.6.0", hmacKey: "audit-keys-test" }).pipe(
  Layer.provide(Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }))),
);

const detailKeys: ReadonlyArray<string> = AUDIT_DETAIL_KEYS;

describe("audit detail keys", () => {
  it.effect("the wide event schema holds the base keys and the detail keys, no more", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        Object.keys(AuditWideEvent.fields).slice().sort(),
        [...BASE_KEYS, ...detailKeys].slice().sort(),
      );
    }),
  );

  for (const key of AUDIT_DETAIL_KEYS) {
    const spec = CASES[key];

    it.effect(`${key} reaches the row from the server detail`, () =>
      Effect.gen(function* () {
        const audit = yield* Audit;
        const row = yield* audit.event({
          event: "x",
          targetType: "draft",
          targetId: "abc",
          outcome: "success",
          detail: spec.detail,
        });
        assert.notStrictEqual(row.event, "tailplan.audit.invalid");
        assert.isTrue(spec.kept(Object.entries(row).find(([k]) => k === key)?.[1]), key);
      }).pipe(Effect.provide(auditLayer)),
    );

    it.effect(`${key} accepts the row value the server produces and rejects a bad one`, () =>
      Effect.gen(function* () {
        const audit = yield* Audit;
        const made = yield* audit.event({
          event: "x",
          targetType: "draft",
          targetId: "abc",
          outcome: "success",
          detail: spec.detail,
        });
        const value = Object.entries(made).find(([k]) => k === key)?.[1];
        assert.isTrue(Result.isSuccess(decodeAuditWideEvent({ ...BASE_ROW, [key]: value })), key);
        assert.isTrue(
          Result.isFailure(decodeAuditWideEvent({ ...BASE_ROW, [key]: spec.bad })),
          `${key} bad`,
        );
      }).pipe(Effect.provide(auditLayer)),
    );
  }
});
