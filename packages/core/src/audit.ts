/**
 * Audit wide events (`logs` standard, section 2): one schema-checked JSON line per audit event,
 * with no email address, free text or nested value. A port of `audit_wide_event` and its helpers in
 * `tailplan_server.py`.
 *
 * A row that passes goes out as compact, sorted-key JSON. `outcome: "success"` rows go to stdout.
 * `outcome: "error"` rows, including the `tailplan.audit.invalid` fallback, go to stderr with no
 * `<3>` prefix. The service never fails: a row that fails its own check becomes the fallback row.
 */
import { Context, Effect, Layer, Result } from "effect";
import { createHmac, randomBytes } from "node:crypto";
import { pyStrip } from "@pressbed/ui/py";
import { resolveEnv, type EnvConflictError, type Environ } from "./brand.ts";
import * as R from "./audit-rules.ts";
import { GRANT_TYPES, VISIBILITIES, WORKSPACE_ROLES, decodeAuditWideEvent } from "./schemas.ts";
import type { AuditWideEvent } from "./schemas.ts";

export { AUDIT_EVENT_VERSION, uiAuditFields } from "./audit-rules.ts";

/** Who did it: the fields of a session or key that the audit reads. */
export interface AuditActor {
  readonly accountId?: unknown;
  readonly email?: unknown;
  readonly apiKeyId?: unknown;
  readonly instanceRole?: unknown;
}

/** One audit event as the server calls it. `detail` is free-form: the audit keeps only known keys. */
export interface AuditInput {
  readonly event: unknown;
  readonly actor?: AuditActor | null | undefined;
  readonly targetType?: unknown;
  readonly targetId?: unknown;
  readonly outcome: string;
  readonly detail?: unknown;
}

export type AuditStream = "stdout" | "stderr";

/** Where finished lines go. The default writes to the process streams. */
export class AuditSink extends Context.Service<
  AuditSink,
  { readonly write: (stream: AuditStream, line: string) => Effect.Effect<void> }
>()("@pressbed/core/AuditSink") {
  static readonly layer = Layer.succeed(
    AuditSink,
    AuditSink.of({
      write: (stream, line) =>
        Effect.sync(() => {
          (stream === "stdout" ? process.stdout : process.stderr).write(`${line}\n`);
        }),
    }),
  );
}

export interface AuditOptions {
  /** `release` of every row: the server version. */
  readonly release: string;
  /** Key for `actor_hash`. A missing key becomes a random one, so hashes change on restart. */
  readonly hmacKey?: string | Uint8Array | undefined;
  readonly now?: (() => Date) | undefined;
  readonly runId?: (() => string) | undefined;
}

export class Audit extends Context.Service<
  Audit,
  {
    /** 16 hex characters of the keyed hash of a value that must not leave the host. */
    readonly hash: (value: string) => string;
    /** Build the checked wide event. Never fails. */
    readonly event: (input: AuditInput) => Effect.Effect<AuditWideEvent>;
    /** Build the wide event and write its line to the sink. Never fails. */
    readonly emit: (input: AuditInput) => Effect.Effect<AuditWideEvent>;
  }
>()("@pressbed/core/Audit") {}

// --- Row building ------------------------------------------------------------------------------

type Detail = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Detail =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REJECTED_ACTOR_KEY_IDS: ReadonlySet<string> = new Set([
  "oidc",
  "tailscale",
  "tailscale_header",
  "view",
  "bootstrap",
  "anonymous",
]);

const isoMillis = (date: Date): string => date.toISOString();

interface Builder {
  readonly hash: (value: string) => string;
  readonly release: string;
  readonly now: () => Date;
  readonly runId: () => string;
}

const actorOf = (
  builder: Builder,
  actor: AuditActor | null | undefined,
): readonly [hash: string, kind: string] => {
  const source: AuditActor = isRecord(actor) ? actor : {};
  const accountId = source.accountId;
  const email = source.email;
  let identity: string;
  if (typeof accountId === "string" && accountId !== "") {
    identity = `account:${accountId}`;
  } else if (typeof email === "string" && pyStrip(email) !== "") {
    identity = `email:${R.casefold(pyStrip(email))}`;
  } else {
    return ["", "anonymous"];
  }
  const apiKeyId = source.apiKeyId;
  let kind = "member";
  if (accountId === "local") {
    kind = "local";
  } else if (accountId === "anonymous") {
    kind = "anonymous";
  } else if (
    typeof apiKeyId === "string" &&
    apiKeyId !== "" &&
    !REJECTED_ACTOR_KEY_IDS.has(apiKeyId)
  ) {
    kind = "api_key";
  } else if (source.instanceRole === "admin") {
    kind = "owner";
  }
  return [builder.hash(identity), kind];
};

/** Flatten a detail into scalar keys. A key or value outside the lists is dropped. */
const detailOf = (
  builder: Builder,
  detail: Detail,
): Record<string, string | number | boolean> | undefined => {
  const flat: Record<string, string | number | boolean | undefined> = {};
  let unhashable = false;
  const choice = (value: unknown, allowed: ReadonlyArray<string>): string | undefined =>
    typeof value === "string" && allowed.includes(value) ? value : undefined;
  // Python tests set membership with a hash, so a list or object value raises there.
  const choiceSet = (value: unknown, allowed: ReadonlySet<string>): string | undefined => {
    if (typeof value === "object" && value !== null) {
      unhashable = true;
      return undefined;
    }
    return typeof value === "string" && allowed.has(value) ? value : undefined;
  };
  const grants = detail["grants"];
  const grantValue = detail["value"];
  flat["client.address"] = R.normalizeIp(detail["sourceIp"]);
  flat["auth_method"] = choice(
    R.pyTruthy(detail["method"]) ? detail["method"] : detail["authMethod"],
    R.AUDIT_METHODS,
  );
  flat["reason"] = choice(detail["reason"], R.AUDIT_REASONS);
  flat["action"] = choice(detail["action"], R.AUDIT_ACTIONS);
  flat["created"] = typeof detail["created"] === "boolean" ? detail["created"] : undefined;
  flat["draft_version"] = R.auditCount(detail["version"]);
  flat["visibility"] = choice(detail["visibility"], VISIBILITIES);
  flat["workspace"] = R.auditKeep(detail["workspace"]);
  flat["grant_count"] = Array.isArray(grants) ? grants.length : undefined;
  flat["grant_type"] = choice(detail["type"], GRANT_TYPES);
  flat["grant_role"] = choice(detail["role"], WORKSPACE_ROLES);
  flat["grant_hash"] =
    typeof grantValue === "string" && pyStrip(grantValue) !== ""
      ? builder.hash(`grant:${R.casefold(pyStrip(grantValue))}`)
      : undefined;
  flat["session_count"] = R.auditCount(detail["sessions"]);
  flat["item_count"] = R.auditCount(detail["count"]);
  flat["ui_version"] = R.auditKeep(detail["uiVersion"], R.UI_VERSION_RE);
  flat["ui_theme"] = choiceSet(detail["uiTheme"], R.uiThemes());
  flat["ui_accent"] = choiceSet(detail["uiAccent"], R.uiAccents());
  flat["ui_viz"] = choiceSet(detail["uiViz"], R.uiViz());
  flat["ui_css_bytes"] = R.auditCount(detail["uiCssBytes"]);
  flat["custom_css_bytes"] = R.auditCount(detail["customCssBytes"]);
  flat["has_dark_mode"] =
    typeof detail["hasDarkMode"] === "boolean" ? detail["hasDarkMode"] : undefined;
  flat["share_mode"] = choice(detail["shareMode"], R.AUDIT_SHARE_MODES);
  flat["share_host"] = choice(detail["shareHost"], R.AUDIT_SHARE_HOSTS);
  flat["passphrase_protected"] =
    typeof detail["passphraseProtected"] === "boolean" ? detail["passphraseProtected"] : undefined;
  if (unhashable) {
    return undefined;
  }
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(flat)) {
    if (value !== undefined) {
      kept[key] = value;
    }
  }
  return kept;
};

const rowOf = (builder: Builder, input: AuditInput): Record<string, unknown> | undefined => {
  const [actorHash, actorKindRaw] = actorOf(builder, input.actor);
  const actorKind = input.outcome === "denied" ? "anonymous" : actorKindRaw;
  const kind =
    typeof input.targetType === "string" &&
    (R.AUDIT_TARGET_TYPES as ReadonlyArray<string>).includes(input.targetType)
      ? input.targetType
      : "other";
  const targetId = input.targetId;
  let target: string;
  if (!R.pyTruthy(targetId)) {
    target = "";
  } else if (kind === "principal" && typeof targetId === "string") {
    target = builder.hash(`principal:${R.casefold(pyStrip(targetId))}`);
  } else {
    target = R.auditKeep(targetId) ?? "other";
  }
  const failed = input.outcome !== "success";
  const detail = detailOf(builder, isRecord(input.detail) ? input.detail : {});
  if (detail === undefined) {
    return undefined;
  }
  const name =
    typeof input.event === "string" && R.AUDIT_NAME_RE.test(input.event) ? input.event : "other";
  return {
    event: `tailplan.${name}`,
    event_version: R.AUDIT_EVENT_VERSION,
    run_id: builder.runId(),
    started_at: isoMillis(builder.now()),
    duration_ms: 0,
    outcome: failed ? "error" : "success",
    error_type: failed ? (input.outcome === "denied" ? "denied" : "failure") : "",
    release: builder.release,
    actor_hash: actorHash,
    actor_kind: actorKind,
    target_type: kind,
    target_id: target,
    ...detail,
  };
};

const fallbackRow = (builder: Builder): Record<string, unknown> => ({
  event: "tailplan.audit.invalid",
  event_version: R.AUDIT_EVENT_VERSION,
  run_id: builder.runId(),
  started_at: isoMillis(builder.now()),
  duration_ms: 0,
  outcome: "error",
  error_type: "failure",
  release: "other",
  actor_hash: "",
  actor_kind: "other",
  target_type: "other",
  target_id: "",
});

const check = (row: Record<string, unknown> | undefined): AuditWideEvent | undefined => {
  if (row === undefined) {
    return undefined;
  }
  const decoded = decodeAuditWideEvent(row);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
};

/** Build the wide event for one audit event: port of `audit_wide_event`. */
const build = (builder: Builder, input: AuditInput): AuditWideEvent =>
  check(rowOf(builder, input)) ??
  // The fallback row is valid by construction: it has no detail and only fixed values.
  check(fallbackRow(builder)) ??
  ({
    event: "tailplan.audit.invalid",
    event_version: 1,
    run_id: builder.runId(),
    started_at: isoMillis(builder.now()),
    duration_ms: 0,
    outcome: "error",
    error_type: "failure",
    release: "other",
    actor_hash: "",
    actor_kind: "other",
    target_type: "other",
    target_id: "",
  } satisfies AuditWideEvent);

/** The compact, sorted-key JSON line of a row: `json.dumps(row, separators=(",", ":"), sort_keys=True)`. */
export const auditLine = (row: AuditWideEvent): string => {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    sorted[key] = (row as Readonly<Record<string, unknown>>)[key];
  }
  return JSON.stringify(sorted);
};

/** `stdout` for a success row, `stderr` for an error row. No `<3>` prefix: the host adds severity. */
export const auditStream = (row: AuditWideEvent): AuditStream =>
  row.outcome === "success" ? "stdout" : "stderr";

/** Build an `Audit` service value from options. Pure except for the optional random key. */
export const makeAudit = (
  options: AuditOptions,
): Effect.Effect<Audit["Service"], never, AuditSink> =>
  Effect.gen(function* () {
    const sink = yield* AuditSink;
    const rawKey = options.hmacKey;
    const key: string | Uint8Array =
      typeof rawKey === "string" && pyStrip(rawKey) !== ""
        ? pyStrip(rawKey)
        : rawKey instanceof Uint8Array && rawKey.length > 0
          ? rawKey
          : randomBytes(32);
    const builder: Builder = {
      hash: (value) => createHmac("sha256", key).update(value, "utf8").digest("hex").slice(0, 16),
      release: options.release,
      now: options.now ?? (() => new Date()),
      runId: options.runId ?? (() => randomBytes(16).toString("hex")),
    };
    const event = (input: AuditInput) => Effect.sync(() => build(builder, input));
    const emit = (input: AuditInput) =>
      Effect.flatMap(event(input), (row) =>
        Effect.as(sink.write(auditStream(row), auditLine(row)), row),
      );
    return Audit.of({ hash: builder.hash, event, emit });
  });

/** The service with explicit options. */
export const layer = (options: AuditOptions): Layer.Layer<Audit, never, AuditSink> =>
  Layer.effect(Audit, makeAudit(options));

/**
 * The service with the HMAC key read from `PRESSBED_AUDIT_HMAC_KEY` (or the legacy
 * `TAILPLAN_AUDIT_HMAC_KEY`). It fails at start-up when both names are set to different values.
 */
export const layerFromEnv = (
  release: string,
  environ?: Environ,
): Layer.Layer<Audit, EnvConflictError, AuditSink> =>
  Layer.effect(
    Audit,
    Effect.gen(function* () {
      const configured = yield* resolveEnv(
        "AUDIT_HMAC_KEY",
        environ === undefined ? {} : { environ },
      );
      return yield* makeAudit({ release, hmacKey: configured });
    }),
  );
