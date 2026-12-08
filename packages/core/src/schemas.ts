/**
 * One `effect/Schema` source of truth for the Pressbed server core: ports of the validation rules
 * in `tailplan_server.py` for drafts, versions, uploads, slugs, tags, visibility, roles, grants,
 * the `rbac-policy.json` file, API keys, connect and device codes, and the audit wide event.
 *
 * Each schema decodes the same inputs the Python code accepts and refuses the rest.
 */
import { Schema } from "effect";
import { pyStrip } from "@pressbed/ui/py";
import * as R from "./audit-rules.ts";

// --- Limits ------------------------------------------------------------------------------------

export const MAX_HTML_BYTES = 512 * 1024;
export const MAX_PAGES_PER_UPLOAD = 50;
export const MAX_DEPTH = 512;
export const MAX_PAGE_PATH_LENGTH = 200;
export const MAX_PAGE_PATH_SEGMENTS = 6;
export const MAX_REQUEST_BYTES = MAX_HTML_BYTES * 6 + 64 * 1024;
export const MAX_VERSION_NUMBER = 999_999_999;
export const MAX_TAGS_PER_DRAFT = 10;
export const MAX_BULK_DRAFTS = 200;

// --- Names and patterns -------------------------------------------------------------------------

export const DRAFT_ID_RE = /^[a-z0-9]{6,32}$/u;
export const GENERATED_DRAFT_ID_RE = /^[a-z0-9]{12}$/u;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/u;
export const DRAFT_REF_RE = /^[a-z0-9][a-z0-9-]{1,39}$/u;
export const PAGE_SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;
export const SHA256_RE = /^[a-f0-9]{64}$/u;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._~-]{1,128}$/u;
export const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
export const WORKSPACE_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
export const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/u;
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

/** An email needs a dotted domain. Dot-free logins such as `alice@github` are Tailscale logins. */
export const EMAIL_RE =
  /^(?=[^@]{1,64}@)[^@\s.]+(?:\.[^@\s.]+)*@(?=[^@]{1,255}$)[^@\s.]+(?:\.[^@\s.]+)+$/u;
/** A Tailscale login is printable ASCII: no spaces, zero-width or right-to-left characters. */
export const TAILSCALE_LOGIN_RE =
  /^[A-Za-z0-9_%+'][A-Za-z0-9._%+'-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u;

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "app",
  "assets",
  "auth",
  "blog",
  "cdn",
  "cli",
  "d",
  "dashboard",
  "docs",
  "files",
  "help",
  "login",
  "mail",
  "postplan",
  "raw",
  "signin",
  "static",
  "status",
  "support",
  "taildoc",
  "tailplan",
  "ui",
  "www",
  "disable",
  "enable",
  "delete",
  "favorite",
  "unfavorite",
  "archive",
  "unarchive",
  "tags",
  "sharing",
  "share",
]);

export const RESERVED_PAGE_ROOTS: ReadonlySet<string> = new Set([
  "v",
  "raw",
  "content",
  "share",
  "preview.png",
  "api",
  "healthz",
  "readyz",
  "favicon.ico",
  "favicon.png",
  "favicon.svg",
]);

export const VISIBILITIES = ["private", "workspace", "authenticated", "link"] as const;
export const INSTANCE_ROLES = ["admin", "auditor"] as const;
export const WORKSPACE_ROLES = ["viewer", "editor", "admin"] as const;
export const GRANT_TYPES = ["email", "group", "workspace", "tailscale_login"] as const;
export const GRANT_ROLES = ["viewer", "editor"] as const;
export const AUTH_MODES = ["api_key", "tailscale", "oidc"] as const;
export const VIEWER_AUTH_MODES = ["network", "per-draft", "session"] as const;

// --- Helpers -----------------------------------------------------------------------------------

const hasControl = (value: string): boolean =>
  Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });

const pattern = (rx: RegExp) => Schema.String.check(Schema.isPattern(rx));

/** An integer in `[min, max]`. JSON booleans never pass: `Schema.Int` refuses them. */
const intBetween = (min: number, max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(min), Schema.isLessThanOrEqualTo(max));

// --- Identifiers -------------------------------------------------------------------------------

export const DraftId = pattern(DRAFT_ID_RE).pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

export const DraftRef = pattern(DRAFT_REF_RE);
export const Sha256 = pattern(SHA256_RE);
export const IdempotencyKey = pattern(IDEMPOTENCY_KEY_RE);
export const Workspace = pattern(WORKSPACE_RE);
export const VersionNumber = intBetween(1, MAX_VERSION_NUMBER);

/** Why a custom URL slug is invalid, or none when it is valid: port of `slug_problem`. */
export const slugProblem = (slug: unknown): string | undefined => {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    return "Custom URLs are 3-40 characters of a-z, 0-9, and inner hyphens.";
  }
  if (slug.slice(2, 4) === "--") {
    return "Custom URLs cannot have hyphens as the third and fourth characters.";
  }
  if (GENERATED_DRAFT_ID_RE.test(slug)) {
    return "Custom URLs cannot be 12 letters and numbers; that is the draft ID format.";
  }
  if (RESERVED_SLUGS.has(slug)) {
    return `"${slug}" is reserved.`;
  }
  return undefined;
};

export const Slug = Schema.String.check(Schema.makeFilter((value) => slugProblem(value) ?? true));

/** Why a multi-page relative path is invalid, or none: port of `page_path_problem`. */
export const pagePathProblem = (path: unknown): string | undefined => {
  if (typeof path !== "string" || path === "") {
    return "Page path is missing.";
  }
  const segments = path.split("/");
  if (path.length > MAX_PAGE_PATH_LENGTH || segments.length > MAX_PAGE_PATH_SEGMENTS) {
    return `Page path "${path}" is too long.`;
  }
  if (!path.endsWith(".html") || !segments.every((segment) => PAGE_SEGMENT_RE.test(segment))) {
    return (
      `Page path "${path}" must be a relative .html path ` +
      'of letters, numbers, ".", "_", and "-".'
    );
  }
  const first = segments[0] ?? "";
  const root = (first.endsWith(".html") ? first.slice(0, -5) : first).toLowerCase();
  if (RESERVED_PAGE_ROOTS.has(root) || RESERVED_PAGE_ROOTS.has(first.toLowerCase())) {
    return `Page path "${path}" uses the reserved name "${root}".`;
  }
  return undefined;
};

export const PagePath = Schema.String.check(
  Schema.makeFilter((value) => pagePathProblem(value) ?? true),
);

// --- Tags --------------------------------------------------------------------------------------

/** One tag after `strip().lower()`. */
export const Tag = Schema.String.check(Schema.isPattern(TAG_RE));

/**
 * Sorted, unique, lowercase tags: port of `normalize_tags`. Returns `undefined` for a bad tag or
 * list. A `limit` of `null` accepts any count, for a list of tags to remove.
 */
export const normalizeTags = (
  value: unknown,
  limit: number | null = MAX_TAGS_PER_DRAFT,
): ReadonlyArray<string> | undefined => {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const tags = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      return undefined;
    }
    const tag = pyStrip(item).toLowerCase();
    if (!TAG_RE.test(tag)) {
      return undefined;
    }
    tags.add(tag);
  }
  if (limit !== null && tags.size > limit) {
    return undefined;
  }
  return [...tags].sort();
};

/** Stored tags: already sorted, unique, lower case, at most ten. */
export const StoredTags = Schema.Array(Tag).check(
  Schema.makeFilter((tags) => {
    const normal = normalizeTags(tags);
    return normal !== undefined &&
      normal.length === tags.length &&
      normal.every((tag, index) => tag === tags[index])
      ? true
      : "Draft tags are invalid.";
  }),
);

// --- Visibility, roles -------------------------------------------------------------------------

export const Visibility = Schema.Literals(VISIBILITIES);
export type Visibility = typeof Visibility.Type;
export const InstanceRole = Schema.Literals(INSTANCE_ROLES);
export const WorkspaceRole = Schema.Literals(WORKSPACE_ROLES);
export type WorkspaceRole = typeof WorkspaceRole.Type;
export const GrantRole = Schema.Literals(GRANT_ROLES);
export type GrantRole = typeof GrantRole.Type;
export const GrantType = Schema.Literals(GRANT_TYPES);
export type GrantType = typeof GrantType.Type;
export const AuthMode = Schema.Literals(AUTH_MODES);
export const ViewerAuthMode = Schema.Literals(VIEWER_AUTH_MODES);

// --- Grants ------------------------------------------------------------------------------------

const normalizePrincipalValue = (value: string): string => {
  const stripped = pyStrip(value);
  return stripped.replace(/^\/+/u, "").toLowerCase();
};

/**
 * The stored form of a grant value: port of `normalize_grant`. Returns the problem text when the
 * grant is invalid, so callers can tell the user.
 */
export const normalizeGrant = (
  principalType: unknown,
  value: unknown,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string } => {
  if (
    typeof principalType !== "string" ||
    !(GRANT_TYPES as ReadonlyArray<string>).includes(principalType)
  ) {
    return {
      ok: false,
      error: "Grant type must be email, group, workspace, or tailscale_login.",
    };
  }
  if (typeof value !== "string" || pyStrip(value) === "" || value.length > 255) {
    return { ok: false, error: "Grant value is required." };
  }
  if (hasControl(value)) {
    return { ok: false, error: "Grant value has control characters." };
  }
  const normalized =
    principalType === "group" ? normalizePrincipalValue(value) : pyStrip(value).toLowerCase();
  if (principalType === "email" && !EMAIL_RE.test(normalized)) {
    return { ok: false, error: "Grant email is invalid." };
  }
  if (principalType === "workspace" && !WORKSPACE_RE.test(normalized)) {
    return { ok: false, error: "Grant workspace is invalid." };
  }
  if (principalType === "tailscale_login" && !TAILSCALE_LOGIN_RE.test(normalized)) {
    return { ok: false, error: "Grant Tailscale login is invalid." };
  }
  if (normalized === "") {
    return { ok: false, error: "Grant value is required." };
  }
  return { ok: true, value: normalized };
};

/**
 * The stored form of a grant to revoke: port of `revoke_value`. It skips the email and login
 * patterns, so a legacy grant that the patterns now refuse can still be revoked.
 */
export const revokeValue = (
  principalType: unknown,
  value: unknown,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string } => {
  if (
    typeof principalType !== "string" ||
    !(GRANT_TYPES as ReadonlyArray<string>).includes(principalType)
  ) {
    return {
      ok: false,
      error: "Grant type must be email, group, workspace, or tailscale_login.",
    };
  }
  if (typeof value !== "string" || pyStrip(value) === "" || value.length > 255) {
    return { ok: false, error: "Grant value is required." };
  }
  if (hasControl(value)) {
    return { ok: false, error: "Grant value has control characters." };
  }
  const normalized =
    principalType === "group" ? normalizePrincipalValue(value) : pyStrip(value).toLowerCase();
  return normalized === ""
    ? { ok: false, error: "Grant value is required." }
    : { ok: true, value: normalized };
};

/** A grant as a request carries it. The value passes `normalizeGrant` for its type. */
export const GrantInput = Schema.Struct({
  type: GrantType,
  value: Schema.String,
  role: Schema.optionalKey(GrantRole),
}).check(
  Schema.makeFilter((grant) => {
    const result = normalizeGrant(grant.type, grant.value);
    return result.ok ? true : result.error;
  }),
);
export type GrantInput = typeof GrantInput.Type;

// --- RBAC policy -------------------------------------------------------------------------------

const DisplayName = Schema.String.check(
  Schema.makeFilter((value) => {
    const trimmed = pyStrip(value);
    return trimmed !== "" && trimmed.length <= 80 && !hasControl(value)
      ? true
      : "display_name must be short text with no control characters.";
  }),
);

const RuleMatch = Schema.Struct({
  group: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
  tailscale_login: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter((match) => {
    const entries = Object.entries(match);
    if (entries.length === 0 || !entries.every(([, value]) => pyStrip(value) !== "")) {
      return "A rule needs a match with a group, an email, or a tailscale_login.";
    }
    if (match.email !== undefined && !EMAIL_RE.test(pyStrip(match.email).toLowerCase())) {
      return (
        `email ${JSON.stringify(pyStrip(match.email))} is not an email address with a dotted ` +
        "domain. For a Tailscale login such as alice@github, use tailscale_login."
      );
    }
    if (
      match.tailscale_login !== undefined &&
      !TAILSCALE_LOGIN_RE.test(pyStrip(match.tailscale_login).toLowerCase())
    ) {
      return "tailscale_login is not a valid Tailscale login.";
    }
    return true;
  }),
);

export const RbacRule = Schema.Struct({
  match: RuleMatch,
  instance_role: Schema.optionalKey(Schema.NullOr(InstanceRole)),
  workspaces: Schema.optionalKey(
    Schema.Record(Schema.String, WorkspaceRole).check(
      Schema.makeFilter((names) =>
        Object.keys(names).every((name) => WORKSPACE_RE.test(name))
          ? true
          : "A workspace name is lowercase letters, digits, dot, underscore or hyphen.",
      ),
    ),
  ),
  default_workspace: Schema.optionalKey(Schema.NullOr(Workspace)),
  display_name: Schema.optionalKey(Schema.NullOr(DisplayName)),
});
export type RbacRule = typeof RbacRule.Type;

/** The `rbac-policy.json` file. Unknown fields fail, as Python's `RBACPolicy` fails them. */
export const RbacPolicy = Schema.Struct({
  legacy_workspace: Schema.optionalKey(Workspace),
  default_workspace: Schema.optionalKey(Workspace),
  rules: Schema.optionalKey(Schema.Array(RbacRule)),
});
export type RbacPolicy = typeof RbacPolicy.Type;

export const decodeRbacPolicy = Schema.decodeUnknownResult(RbacPolicy, {
  onExcessProperty: "error",
});

/** The same policy as the JSON text of the policy file. */
export const RbacPolicyJson = Schema.fromJsonString(RbacPolicy);

/** The rule in the stored form Python builds: lower-case match values and trimmed names. */
export interface NormalizedRbacRule {
  readonly group: string | null;
  readonly email: string | null;
  readonly tailscaleLogin: string | null;
  readonly instanceRole: "admin" | "auditor" | null;
  readonly workspaces: Readonly<Record<string, WorkspaceRole>>;
  readonly defaultWorkspace: string | null;
  readonly displayName: string | null;
}

export const normalizeRule = (rule: RbacRule): NormalizedRbacRule => ({
  group: rule.match.group === undefined ? null : normalizePrincipalValue(rule.match.group),
  email: rule.match.email === undefined ? null : pyStrip(rule.match.email).toLowerCase(),
  tailscaleLogin:
    rule.match.tailscale_login === undefined
      ? null
      : pyStrip(rule.match.tailscale_login).toLowerCase(),
  instanceRole: rule.instance_role ?? null,
  workspaces: { ...rule.workspaces },
  defaultWorkspace: rule.default_workspace ?? null,
  displayName:
    rule.display_name === undefined || rule.display_name === null
      ? null
      : pyStrip(rule.display_name),
});

// --- Versions, drafts, uploads -----------------------------------------------------------------

const FileSize = intBetween(1, MAX_HTML_BYTES);

export const PageRecord = Schema.Struct({
  path: PagePath,
  fileSha256: Sha256,
  fileSize: FileSize,
});
export type PageRecord = typeof PageRecord.Type;

export const VersionRecord = Schema.Struct({
  versionNumber: VersionNumber,
  fileSha256: Sha256,
  fileSize: FileSize,
  contentHash: Schema.optionalKey(Schema.NullOr(Sha256)),
  pageCount: Schema.optionalKey(Schema.NullOr(intBetween(1, MAX_PAGES_PER_UPLOAD))),
  pages: Schema.optionalKey(
    Schema.NullOr(Schema.Array(PageRecord).check(Schema.isMaxLength(MAX_PAGES_PER_UPLOAD))),
  ),
  createdAt: Schema.optionalKey(Schema.String),
});
export type VersionRecord = typeof VersionRecord.Type;

const Timestamp = Schema.String.check(Schema.isNonEmpty());

export const DraftRecord = Schema.Struct({
  accountId: Schema.optionalKey(Schema.String),
  slug: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isPattern(SLUG_RE)))),
  title: Schema.optionalKey(Schema.String),
  workspace: Schema.optionalKey(Schema.NullOr(Workspace)),
  visibility: Schema.optionalKey(Schema.NullOr(Visibility)),
  tags: Schema.optionalKey(Schema.NullOr(StoredTags)),
  favoritedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  archivedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  deletedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fileSha256: Sha256,
  latestVersionNumber: VersionNumber,
  versions: Schema.optionalKey(
    Schema.Record(Schema.String, VersionRecord).check(
      Schema.makeFilter((record) =>
        Object.keys(record).every((key) => /^[1-9][0-9]{0,8}$/u.test(key))
          ? true
          : "a version key is a positive whole number",
      ),
    ),
  ),
});
export type DraftRecord = typeof DraftRecord.Type;

/** One page in an upload request. */
export const UploadPage = Schema.Struct({
  path: PagePath,
  html: Schema.String,
});

/** Upload metadata: ten optional free-text fields, cleaned and cut by the server. */
export const UploadMetadata = Schema.Struct({
  repoOrg: Schema.optionalKey(Schema.NullOr(Schema.String)),
  repoName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  repoHost: Schema.optionalKey(Schema.NullOr(Schema.String)),
  gitBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  gitCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  gitCommitSubject: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ciRunUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ciActor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ciProvider: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cliVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  gitDirty: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});

/** A draft upload request: one `html` page, or up to 50 `pages`. */
export const UploadRequest = Schema.Struct({
  html: Schema.optionalKey(Schema.String),
  pages: Schema.optionalKey(
    Schema.Array(UploadPage).check(Schema.isMaxLength(MAX_PAGES_PER_UPLOAD)),
  ),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  slug: Schema.optionalKey(Schema.NullOr(Slug)),
  visibility: Schema.optionalKey(Visibility),
  workspace: Schema.optionalKey(Workspace),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  grants: Schema.optionalKey(Schema.Array(GrantInput)),
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
  metadata: Schema.optionalKey(UploadMetadata),
});
export type UploadRequest = typeof UploadRequest.Type;

// --- API keys, connect codes, device codes -----------------------------------------------------

/** The stored API key record: a hash of the token, never the token. */
export const ApiKeyRecord = Schema.Struct({
  accountId: Schema.String,
  name: Schema.String,
  keyHash: Sha256,
  createdAt: Schema.optionalKey(Schema.String),
  lastUsedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  revokedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ApiKeyRecord = typeof ApiKeyRecord.Type;

/** A new key token: `pb_` (or legacy `tp_`) and 43 URL-safe characters. */
export const ApiKeyToken = Schema.String.check(Schema.isPattern(/^(?:pb|tp)_[A-Za-z0-9_-]{43}$/u));

/** A dashboard connect code: `pbc_` (or legacy `tpc_`) and 32 URL-safe characters. */
export const ConnectCode = Schema.String.check(
  Schema.isPattern(/^(?:pbc|tpc)_[A-Za-z0-9_-]{32}$/u),
);

export const UserCode = pattern(USER_CODE_RE);

/** Device user code in `XXXX-XXXX` form, or none: port of `normalize_user_code`. */
export const normalizeUserCode = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > 32) {
    return undefined;
  }
  const raw = value.replace(new RegExp("[\\s-]", "gu"), "").toUpperCase();
  if (raw.length !== 8) {
    return undefined;
  }
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return USER_CODE_RE.test(code) ? code : undefined;
};

export const DeviceLoginStart = Schema.Struct({
  deviceCode: Schema.String.check(Schema.isMinLength(32)),
  userCode: UserCode,
  expiresIn: Schema.Int,
});

export const ConnectCodeIssue = Schema.Struct({
  code: ConnectCode,
  userCode: UserCode,
  expiresIn: Schema.Int,
  expiresAt: Schema.String,
});

// --- Audit wide event --------------------------------------------------------------------------

const AuditText = Schema.String;
const auditOne = <T extends ReadonlyArray<string>>(values: T) => Schema.Literals(values);

const auditRowProblem = (row: Readonly<Record<string, unknown>>): string | undefined => {
  const keys = Object.keys(row);
  if (keys.some((key) => R.AUDIT_KEY_NAME_RE.test(key))) {
    return "audit row: secret-shaped key";
  }
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === "string" && R.auditTextIsLeaky(value)) {
      return `audit row: ${key} value`;
    }
  }
  const event = String(row["event"]);
  const targetType = row["target_type"];
  const targetId = String(row["target_id"]);
  const hashed = targetType === "principal";
  const detail: Record<string, (value: unknown) => boolean> = {
    "client.address": (v) => R.normalizeIp(v) === v,
    auth_method: (v) => (R.AUDIT_METHODS as ReadonlyArray<unknown>).includes(v),
    reason: (v) => (R.AUDIT_REASONS as ReadonlyArray<unknown>).includes(v),
    action: (v) => (R.AUDIT_ACTIONS as ReadonlyArray<unknown>).includes(v),
    created: (v) => typeof v === "boolean",
    draft_version: (v) => R.auditCount(v) === v,
    visibility: (v) => (VISIBILITIES as ReadonlyArray<unknown>).includes(v),
    workspace: (v) => R.auditKeep(v) === v,
    grant_count: (v) => R.auditCount(v) === v,
    grant_type: (v) => (GRANT_TYPES as ReadonlyArray<unknown>).includes(v),
    grant_role: (v) => (WORKSPACE_ROLES as ReadonlyArray<unknown>).includes(v),
    grant_hash: (v) => typeof v === "string" && R.HEX16_RE.test(v),
    session_count: (v) => R.auditCount(v) === v,
    item_count: (v) => R.auditCount(v) === v,
    ui_version: (v) => R.auditKeep(v, R.UI_VERSION_RE) === v,
    ui_theme: (v) => typeof v === "string" && R.uiThemes().has(v),
    ui_accent: (v) => typeof v === "string" && R.uiAccents().has(v),
    ui_viz: (v) => typeof v === "string" && R.uiViz().has(v),
    ui_css_bytes: (v) => R.auditCount(v) === v,
    custom_css_bytes: (v) => R.auditCount(v) === v,
    has_dark_mode: (v) => typeof v === "boolean",
    share_mode: (v) => (R.AUDIT_SHARE_MODES as ReadonlyArray<unknown>).includes(v),
    share_host: (v) => (R.AUDIT_SHARE_HOSTS as ReadonlyArray<unknown>).includes(v),
    passphrase_protected: (v) => typeof v === "boolean",
  };
  for (const key of R.AUDIT_DETAIL_KEYS) {
    const check = detail[key];
    if (key in row && check !== undefined && !check(row[key])) {
      return `audit row: ${key} rule`;
    }
  }
  if (!event.startsWith("tailplan.") || !R.AUDIT_NAME_RE.test(event.slice(9))) {
    return "audit row: event name";
  }
  const outcomeOk =
    (row["outcome"] === "success" && row["error_type"] === "") ||
    (row["outcome"] === "error" &&
      (R.AUDIT_ERROR_TYPES as ReadonlyArray<unknown>).includes(row["error_type"]));
  if (!outcomeOk) {
    return "audit row: outcome";
  }
  if (targetId !== "" && !(hashed ? R.HEX16_RE : R.AUDIT_ID_RE).test(targetId)) {
    return "audit row: target_id";
  }
  return undefined;
};

/**
 * The wide event that leaves the host for one audit event. It has no email address, no free text,
 * and no nested value. Decode with `onExcessProperty: "error"` so an unknown key fails.
 */
export const AuditWideEvent = Schema.Struct({
  event: AuditText,
  event_version: Schema.Literal(R.AUDIT_EVENT_VERSION),
  run_id: pattern(R.RUN_ID_RE),
  started_at: pattern(R.STARTED_AT_RE),
  duration_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  outcome: Schema.Literals(["success", "error"]),
  error_type: Schema.Literals(["", ...R.AUDIT_ERROR_TYPES]),
  release: pattern(R.RELEASE_RE),
  actor_hash: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{16})?$/u)),
  actor_kind: auditOne(R.AUDIT_ACTOR_KINDS),
  target_type: auditOne(R.AUDIT_TARGET_TYPES),
  target_id: AuditText,
  "client.address": Schema.optionalKey(Schema.String),
  auth_method: Schema.optionalKey(auditOne(R.AUDIT_METHODS)),
  reason: Schema.optionalKey(auditOne(R.AUDIT_REASONS)),
  action: Schema.optionalKey(auditOne(R.AUDIT_ACTIONS)),
  created: Schema.optionalKey(Schema.Boolean),
  draft_version: Schema.optionalKey(Schema.Int),
  visibility: Schema.optionalKey(Visibility),
  workspace: Schema.optionalKey(Schema.String),
  grant_count: Schema.optionalKey(Schema.Int),
  grant_type: Schema.optionalKey(GrantType),
  grant_role: Schema.optionalKey(WorkspaceRole),
  grant_hash: Schema.optionalKey(pattern(R.HEX16_RE)),
  session_count: Schema.optionalKey(Schema.Int),
  item_count: Schema.optionalKey(Schema.Int),
  ui_version: Schema.optionalKey(Schema.String),
  ui_theme: Schema.optionalKey(Schema.String),
  ui_accent: Schema.optionalKey(Schema.String),
  ui_viz: Schema.optionalKey(Schema.String),
  ui_css_bytes: Schema.optionalKey(Schema.Int),
  custom_css_bytes: Schema.optionalKey(Schema.Int),
  has_dark_mode: Schema.optionalKey(Schema.Boolean),
  share_mode: Schema.optionalKey(auditOne(R.AUDIT_SHARE_MODES)),
  share_host: Schema.optionalKey(auditOne(R.AUDIT_SHARE_HOSTS)),
  passphrase_protected: Schema.optionalKey(Schema.Boolean),
}).check(Schema.makeFilter((row) => auditRowProblem(row) ?? true));
export type AuditWideEvent = typeof AuditWideEvent.Type;

export const decodeAuditWideEvent = Schema.decodeUnknownResult(AuditWideEvent, {
  onExcessProperty: "error",
});
