/**
 * Every audit detail key must exist in all three places that handle it: the `detailOf` mapping,
 * the `AuditWideEvent` schema and its `auditRowProblem` rule. A key that misses the schema makes
 * the whole row fall back to `tailplan.audit.invalid`, so the event is lost without an error.
 * The `Record` type below fails `pnpm run typecheck` when a key has no case.
 */
import { assert, describe, it } from "@effect/vitest";
import { bundle } from "@pressbed/ui/bundler";
import * as T from "@pressbed/ui/color/tokens";
import { Effect, Layer, Result } from "effect";
import { Audit, AuditSink, layer, uiAuditFields } from "../src/audit.ts";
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
  /** The server detail field that feeds an integer count. Set only for `auditCount` keys. */
  readonly countField?: string;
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
  draft_version: {
    detail: { version: 3 },
    kept: (v) => v === 3,
    bad: -1,
    countField: "version",
  },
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
  session_count: {
    detail: { sessions: 2 },
    kept: (v) => v === 2,
    bad: -1,
    countField: "sessions",
  },
  item_count: {
    detail: { count: 5 },
    kept: (v) => v === 5,
    bad: -1,
    countField: "count",
  },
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
  ui_css_bytes: {
    detail: { uiCssBytes: 10 },
    kept: (v) => v === 10,
    bad: -1,
    countField: "uiCssBytes",
  },
  custom_css_bytes: {
    detail: { customCssBytes: 20 },
    kept: (v) => v === 20,
    bad: -1,
    countField: "customCssBytes",
  },
  has_dark_mode: { detail: { hasDarkMode: false }, kept: (v) => v === false, bad: "yes" },
  share_mode: { detail: { shareMode: "e2ee" }, kept: (v) => v === "e2ee", bad: "private" },
  share_host: { detail: { shareHost: "share" }, kept: (v) => v === "share", bad: "evil" },
  passphrase_protected: {
    detail: { passphraseProtected: true },
    kept: (v) => v === true,
    bad: "yes",
  },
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

/** Not a non-negative safe integer: the row must drop each of these and keep its siblings. */
const INVALID_COUNTS: ReadonlyArray<readonly [label: string, value: unknown]> = [
  ["negative", -1],
  ["fraction", 1.5],
  ["NaN", Number.NaN],
  ["positive infinity", Number.POSITIVE_INFINITY],
  ["negative infinity", Number.NEGATIVE_INFINITY],
  ["above MAX_SAFE_INTEGER", 2 ** 53],
  ["numeric string", "3"],
  ["boolean", true],
  ["null", null],
  ["object", {}],
  ["array", []],
];

/** A valid detail field of another key. It must survive when a count field is dropped. */
const SIBLING = { detail: { action: "delete" }, key: "action", value: "delete" } as const;

const emit = (detail: Record<string, unknown>) =>
  Effect.gen(function* () {
    const audit = yield* Audit;
    return yield* audit.event({
      event: "x",
      targetType: "draft",
      targetId: "abc",
      outcome: "success",
      detail,
    });
  }).pipe(Effect.provide(auditLayer));

const rowValue = (row: AuditWideEvent, key: string): unknown => Reflect.get(row, key);

const COUNT_KEYS = AUDIT_DETAIL_KEYS.filter((key) => CASES[key].countField !== undefined);

describe("audit count detail keys", () => {
  it.effect("the count keys are the ones a case marks", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(COUNT_KEYS.slice(), [
        "draft_version",
        "session_count",
        "item_count",
        "ui_css_bytes",
        "custom_css_bytes",
      ]);
    }),
  );

  for (const key of COUNT_KEYS) {
    const field = CASES[key].countField ?? "";

    for (const [label, value] of [
      ["zero", 0],
      ["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
    ] as const) {
      it.effect(`${key} keeps ${label} and its sibling`, () =>
        Effect.gen(function* () {
          const row = yield* emit({ ...SIBLING.detail, [field]: value });
          assert.notStrictEqual(row.event, "tailplan.audit.invalid");
          assert.strictEqual(rowValue(row, key), value);
          assert.strictEqual(rowValue(row, SIBLING.key), SIBLING.value);
        }),
      );
    }

    for (const [label, value] of INVALID_COUNTS) {
      it.effect(`${key} drops ${label} and keeps its sibling`, () =>
        Effect.gen(function* () {
          const row = yield* emit({ ...SIBLING.detail, [field]: value });
          assert.notStrictEqual(row.event, "tailplan.audit.invalid");
          assert.strictEqual(rowValue(row, key), undefined);
          assert.strictEqual(rowValue(row, SIBLING.key), SIBLING.value);
          assert.isTrue(Result.isSuccess(decodeAuditWideEvent(row)), `${key} row decodes`);
        }),
      );
    }
  }

  const NOT_AN_ARRAY = INVALID_COUNTS.filter(([, value]) => !Array.isArray(value));

  it.effect("grant_count is the length of an empty list, 0, and keeps its sibling", () =>
    Effect.gen(function* () {
      const row = yield* emit({ ...SIBLING.detail, grants: [] });
      assert.strictEqual(rowValue(row, "grant_count"), 0);
      assert.strictEqual(rowValue(row, SIBLING.key), SIBLING.value);
    }),
  );

  for (const [label, value] of NOT_AN_ARRAY) {
    it.effect(`grant_count drops ${label} and keeps its sibling`, () =>
      Effect.gen(function* () {
        const row = yield* emit({ ...SIBLING.detail, grants: value });
        assert.strictEqual(rowValue(row, "grant_count"), undefined);
        assert.strictEqual(rowValue(row, SIBLING.key), SIBLING.value);
      }),
    );
  }
});

describe("bundler to audit event", () => {
  const themed = (T.presets().keys().next().value ?? "") as string;
  const accent = Object.keys(T.accents())[0] ?? "";
  const viz = Object.keys(T.vizSets())[0] ?? "";
  const page = (rootAttrs: string): string =>
    `<!doctype html><html ${rootAttrs}><head><meta charset="utf-8">` +
    '<meta name="pressbed-ui" content="1"><title>t</title></head>' +
    '<body><main style="color:red"><div data-slot="stat-strip"><div data-slot="stat"></div>' +
    '</div><div data-slot="chart"></div></main></body></html>';

  const pages: ReadonlyArray<readonly [string, string]> = [
    ["a default page", page("")],
    [
      "a page that picks theme, accent, viz and light mode",
      page(
        `data-ui-theme="${themed}" data-ui-accent="${accent}" data-ui-viz="${viz}" data-ui-mode="light"`,
      ),
    ],
  ];

  for (const [label, html] of pages) {
    it.effect(`every UI audit key from a real bundle of ${label} lands in the row`, () =>
      Effect.gen(function* () {
        const [, meta] = bundle(html, "standalone");
        assert.isTrue(meta.uiCssBytes > 0, "the bundle holds Pigment CSS");
        assert.isTrue(meta.customCssBytes > 0, "the page holds custom CSS");
        const row = yield* emit(uiAuditFields(meta));
        assert.notStrictEqual(row.event, "tailplan.audit.invalid");
        assert.isTrue(Result.isSuccess(decodeAuditWideEvent(row)), "the row decodes");
        assert.deepStrictEqual(
          {
            ui_version: rowValue(row, "ui_version"),
            ui_theme: rowValue(row, "ui_theme"),
            ui_accent: rowValue(row, "ui_accent"),
            ui_viz: rowValue(row, "ui_viz"),
            ui_css_bytes: rowValue(row, "ui_css_bytes"),
            custom_css_bytes: rowValue(row, "custom_css_bytes"),
            has_dark_mode: rowValue(row, "has_dark_mode"),
          },
          {
            ui_version: meta.uiVersion,
            ui_theme: meta.uiTheme ?? meta.uiSurface,
            ui_accent: meta.uiAccent,
            ui_viz: meta.uiViz,
            ui_css_bytes: meta.uiCssBytes,
            custom_css_bytes: meta.customCssBytes,
            has_dark_mode: meta.hasDarkMode,
          },
        );
      }),
    );
  }

  it.effect("the themed page really sets the bundler theme and light mode", () =>
    Effect.sync(() => {
      const [, meta] = bundle(pages[1]?.[1] ?? "", "standalone");
      assert.strictEqual(meta.uiTheme ?? meta.uiSurface, themed);
      assert.strictEqual(meta.uiAccent, accent);
      assert.strictEqual(meta.uiViz, viz);
      assert.isFalse(meta.hasDarkMode);
    }),
  );
});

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

describe("public share audit events", () => {
  const events: ReadonlyArray<
    readonly [event: string, outcome: string, detail: Record<string, unknown>]
  > = [
    [
      "draft.public_share.create",
      "success",
      { shareMode: "e2ee", shareHost: "s", passphraseProtected: true, version: 3 },
    ],
    ["draft.public_share.create", "success", { shareMode: "public", shareHost: "share" }],
    ["draft.public_share.revoke", "success", { shareMode: "public", shareHost: "share" }],
    [
      "draft.public_share.blocked",
      "failure",
      { shareMode: "e2ee", shareHost: "s", reason: "scan_blocked", count: 2 },
    ],
  ];
  for (const [event, outcome, detail] of events) {
    it.effect(`${event} (${outcome}) decodes with no invalid fallback`, () =>
      Effect.gen(function* () {
        const audit = yield* Audit;
        const row = yield* audit.event({
          event,
          targetType: "draft",
          targetId: "abc",
          outcome,
          detail,
        });
        assert.strictEqual(row.event, `tailplan.${event}`);
        assert.isTrue(Result.isSuccess(decodeAuditWideEvent(row)), "the row decodes");
        assert.strictEqual(rowValue(row, "share_mode"), detail["shareMode"]);
        assert.strictEqual(rowValue(row, "share_host"), detail["shareHost"]);
        if (outcome === "failure") {
          assert.strictEqual(row.outcome, "error");
          assert.strictEqual(row.error_type, "failure");
          assert.strictEqual(rowValue(row, "reason"), "scan_blocked");
        }
      }).pipe(Effect.provide(auditLayer)),
    );
  }

  it.effect("no detail key ends in a secret-shaped name", () =>
    Effect.sync(() => {
      assert.isFalse(detailKeys.includes("has_passphrase"));
    }),
  );
});
