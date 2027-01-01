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
import { MAX_HTML_BYTES, MAX_PAGES_PER_UPLOAD } from "./html-rules.ts";

// --- Limits ------------------------------------------------------------------------------------

export { MAX_HTML_BYTES, MAX_PAGES_PER_UPLOAD };
export const MAX_PAGE_PATH_LENGTH = 200;
export const MAX_PAGE_PATH_SEGMENTS = 6;
export const MAX_VERSION_NUMBER = 999_999_999;
export const MAX_TAGS_PER_DRAFT = 10;
export const MAX_BULK_DRAFTS = 200;

// --- Names and patterns -------------------------------------------------------------------------

export const DRAFT_ID_RE = /^[a-z0-9]{6,32}$/u;
export const GENERATED_DRAFT_ID_RE = /^[a-z0-9]{12}$/u;
/**
 * The id of an agent thread that a turn token binds. T3 Code ids carry colons and percent escapes
 * (`mcp:launch:<hex>`, `thread:delegated-task:...`). No slash, backslash, space or leading dot.
 * The id is never a file name: the token file is named by its SHA-256.
 */
export const TURN_THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9._:%-]{0,255}$/u;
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

export const RESERVED_SLUGS: ReadonlySet<string> = new Set(
  "admin api app assets auth blog cdn cli d dashboard docs files help login mail postplan raw signin static status support taildoc tailplan ui www disable enable delete favorite unfavorite archive unarchive tags sharing share".split(
    " ",
  ),
);

export const RESERVED_PAGE_ROOTS: ReadonlySet<string> = new Set(
  "v raw content share preview.png api healthz readyz favicon.ico favicon.png favicon.svg".split(
    " ",
  ),
);

export const VISIBILITIES = ["private", "workspace", "authenticated", "link"] as const;
export const INSTANCE_ROLES = ["admin", "auditor"] as const;
export const WORKSPACE_ROLES = ["viewer", "editor", "admin"] as const;
export const GRANT_TYPES = ["email", "group", "workspace", "tailscale_login"] as const;
export const GRANT_ROLES = ["viewer", "commenter", "interactor", "editor"] as const;
export const AUTH_MODES = ["api_key", "tailscale", "oidc"] as const;
export const VIEWER_AUTH_MODES = ["network", "per-draft", "session"] as const;

// --- Helpers -----------------------------------------------------------------------------------

/** True when `value` holds a C0 control character or DEL. */
const hasControl = (value: string): boolean => /[^ -~\u0080-\u{10FFFF}]/u.test(value);

/** A predicate: is the value one of `values`? */
const oneOf =
  (values: ReadonlyArray<unknown>) =>
  (value: unknown): boolean =>
    values.includes(value);

const pattern = (rx: RegExp) => Schema.String.check(Schema.isPattern(rx));

/** An integer in `[min, max]`. JSON booleans never pass: `Schema.Int` refuses them. */
const intBetween = (min: number, max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(min), Schema.isLessThanOrEqualTo(max));

// --- Identifiers -------------------------------------------------------------------------------

export const DraftId = pattern(DRAFT_ID_RE).pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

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
  return RESERVED_SLUGS.has(slug) ? `"${slug}" is reserved.` : undefined;
};

export const Slug = Schema.String.check(Schema.makeFilter((value) => slugProblem(value) ?? true));

/** Why a multi-page relative path is invalid, or none: port of `page_path_problem`. */
export const pagePathProblem = (path: unknown): string | undefined => {
  if (typeof path !== "string" || path === "") return "Page path is missing.";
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
  const root = first.replace(/\.html$/u, "").toLowerCase();
  return RESERVED_PAGE_ROOTS.has(root) || RESERVED_PAGE_ROOTS.has(first.toLowerCase())
    ? `Page path "${path}" uses the reserved name "${root}".`
    : undefined;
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
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const tags = new Set<string>();
  for (const item of value) {
    // An empty tag fails `TAG_RE`, so a non-string item fails too.
    const tag = typeof item === "string" ? pyStrip(item).toLowerCase() : "";
    if (!TAG_RE.test(tag)) return undefined;
    tags.add(tag);
  }
  return limit !== null && tags.size > limit ? undefined : [...tags].sort();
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

// --- Grants ------------------------------------------------------------------------------------

const normalizePrincipalValue = (value: string): string => {
  const stripped = pyStrip(value);
  return stripped.replace(/^\/+/u, "").toLowerCase();
};

type GrantResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string };

const grantFail = (error: string): GrantResult => ({ ok: false, error });

/** The checks that `normalize_grant` and `revoke_value` share, and the stored form of the value. */
const checkGrant = (principalType: unknown, value: unknown): GrantResult => {
  if (typeof principalType !== "string" || !oneOf(GRANT_TYPES)(principalType)) {
    return grantFail("Grant type must be email, group, workspace, or tailscale_login.");
  }
  if (typeof value !== "string" || pyStrip(value) === "" || value.length > 255) {
    return grantFail("Grant value is required.");
  }
  if (hasControl(value)) return grantFail("Grant value has control characters.");
  const normalized =
    principalType === "group" ? normalizePrincipalValue(value) : pyStrip(value).toLowerCase();
  return { ok: true, value: normalized };
};

const requireValue = (result: GrantResult): GrantResult =>
  result.ok && result.value === "" ? grantFail("Grant value is required.") : result;

const GRANT_PATTERNS: Readonly<Record<string, readonly [RegExp, string]>> = {
  email: [EMAIL_RE, "Grant email is invalid."],
  workspace: [WORKSPACE_RE, "Grant workspace is invalid."],
  tailscale_login: [TAILSCALE_LOGIN_RE, "Grant Tailscale login is invalid."],
};

/**
 * The stored form of a grant value: port of `normalize_grant`. Returns the problem text when the
 * grant is invalid, so callers can tell the user.
 */
export const normalizeGrant = (principalType: unknown, value: unknown): GrantResult => {
  const result = checkGrant(principalType, value);
  // `checkGrant` passes only a known grant type, so the lookup never reaches the prototype.
  const rule = result.ok ? GRANT_PATTERNS[String(principalType)] : undefined;
  return rule !== undefined && result.ok && !rule[0].test(result.value)
    ? grantFail(rule[1])
    : requireValue(result);
};

/**
 * The stored form of a grant to revoke: port of `revoke_value`. It skips the email and login
 * patterns, so a legacy grant that the patterns now refuse can still be revoked.
 */
export const revokeValue = (principalType: unknown, value: unknown): GrantResult =>
  requireValue(checkGrant(principalType, value));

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

const ExactName = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value.length > 0 && value.length <= 255 && value === value.trim() && !hasControl(value),
  ),
);
const Subject = {
  issuer: ExactName.check(
    Schema.makeFilter((value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")) &&
        !url.username &&
        !url.password &&
        !/[?#]/u.test(value)
      );
    }),
  ),
  subject: ExactName,
};
const uniqueSubjects = (rows: ReadonlyArray<{ issuer: string; subject: string }>) =>
  new Set(rows.map((row) => JSON.stringify([row.issuer, row.subject]))).size === rows.length;

export const PersonalGrantsJson = Schema.fromJsonString(
  Schema.Struct({
    grants: Schema.Array(
      Schema.Struct({
        ...Subject,
        group: ExactName,
        grant_id: ExactName,
        expires_at: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
    ).check(Schema.makeFilter(uniqueSubjects)),
  }),
);

const PersonalWorkspaces = Schema.Struct({
  bindings: Schema.Array(
    Schema.Struct({
      ...Subject,
      workspace: Workspace,
      account_id: pattern(/^(?:local|[a-f0-9]{32})$/u),
      group: Schema.optionalKey(ExactName),
      required_groups: Schema.optionalKey(Schema.Array(ExactName)),
    }),
  ),
  group: Schema.optionalKey(ExactName),
  grants_file: Schema.optionalKey(
    pattern(/^\/.+$/u).check(Schema.makeFilter((path) => !hasControl(path))),
  ),
  mcp_resource: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((value) => {
        const url = URL.parse(value);
        return (
          url !== null &&
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          url.href === value &&
          !/[?#]/u.test(value) &&
          url.pathname.endsWith("/mcp")
        );
      }),
    ),
  ),
}).check(
  Schema.makeFilter(
    ({ bindings, group, grants_file }) =>
      (group === undefined) === (grants_file === undefined) &&
      (bindings.length > 0 || group !== undefined) &&
      uniqueSubjects(bindings) &&
      new Set(bindings.map((row) => row.account_id)).size === bindings.length &&
      new Set(bindings.map((row) => row.workspace)).size === bindings.length &&
      bindings.every(
        (row) =>
          !row.workspace.startsWith("personal-") &&
          (row.group === undefined || grants_file !== undefined) &&
          (row.required_groups === undefined || row.group !== undefined),
      ),
  ),
);

/** The `rbac-policy.json` file. Unknown fields fail, as Python's `RBACPolicy` fails them. */
export const RbacPolicy = Schema.Struct({
  legacy_workspace: Schema.optionalKey(Workspace),
  default_workspace: Schema.optionalKey(Workspace),
  personal_workspaces: Schema.optionalKey(PersonalWorkspaces),
  rules: Schema.optionalKey(Schema.Array(RbacRule)),
}).check(
  Schema.makeFilter(
    ({ personal_workspaces: personal, rules }) =>
      personal === undefined ||
      (rules ?? []).every((rule) =>
        Object.keys(rule.workspaces ?? {}).every(
          (name) =>
            !name.startsWith("personal-") &&
            !personal.bindings.some((row) => row.workspace === name),
        ),
      ),
  ),
);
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

const lowerStrip = (text: string): string => pyStrip(text).toLowerCase();

const cleanOrNull = (value: string | null | undefined, clean: (text: string) => string) =>
  value === undefined || value === null ? null : clean(value);

export const normalizeRule = (rule: RbacRule): NormalizedRbacRule => ({
  group: cleanOrNull(rule.match.group, normalizePrincipalValue),
  email: cleanOrNull(rule.match.email, lowerStrip),
  tailscaleLogin: cleanOrNull(rule.match.tailscale_login, lowerStrip),
  instanceRole: rule.instance_role ?? null,
  workspaces: { ...rule.workspaces },
  defaultWorkspace: rule.default_workspace ?? null,
  displayName: cleanOrNull(rule.display_name, pyStrip),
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

/** Device user code in `XXXX-XXXX` form, or none: port of `normalize_user_code`. */
export const normalizeUserCode = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > 32) return undefined;
  const raw = value.replace(/[\s-]/gu, "").toUpperCase();
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  // `USER_CODE_RE` takes exactly eight letters, so a raw code of another length fails it.
  return USER_CODE_RE.test(code) ? code : undefined;
};

// --- Audit wide event --------------------------------------------------------------------------

const AuditText = Schema.String;
const auditOne = <T extends ReadonlyArray<string>>(values: T) => Schema.Literals(values);

const auditRowProblem = (row: Readonly<Record<string, unknown>>): string | undefined => {
  if (Object.keys(row).some((key) => R.AUDIT_KEY_NAME_RE.test(key))) {
    return "audit row: secret-shaped key";
  }
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === "string" && R.auditTextIsLeaky(value)) return `audit row: ${key} value`;
  }
  const event = String(row["event"]);
  const targetType = row["target_type"];
  const targetId = String(row["target_id"]);
  const hashed = targetType === "principal";
  const isCount = (v: unknown) => R.auditCount(v) === v;
  const isBoolean = (v: unknown) => typeof v === "boolean";
  const inSet = (values: () => ReadonlySet<string>) => (v: unknown) =>
    typeof v === "string" && values().has(v);
  const detail: Record<string, (value: unknown) => boolean> = {
    "client.address": (v) => R.normalizeIp(v) === v,
    auth_method: oneOf(R.AUDIT_METHODS),
    reason: oneOf(R.AUDIT_REASONS),
    action: oneOf(R.AUDIT_ACTIONS),
    created: isBoolean,
    draft_version: isCount,
    visibility: oneOf(VISIBILITIES),
    workspace: (v) => R.auditKeep(v) === v,
    grant_count: isCount,
    grant_type: oneOf(GRANT_TYPES),
    grant_role: oneOf(WORKSPACE_ROLES),
    grant_hash: (v) => typeof v === "string" && R.HEX16_RE.test(v),
    session_count: isCount,
    item_count: isCount,
    ui_version: (v) => R.auditKeep(v, R.UI_VERSION_RE) === v,
    ui_theme: inSet(R.uiThemes),
    ui_accent: inSet(R.uiAccents),
    ui_viz: inSet(R.uiViz),
    ui_css_bytes: isCount,
    custom_css_bytes: isCount,
    has_dark_mode: isBoolean,
    share_mode: oneOf(R.AUDIT_SHARE_MODES),
    share_host: oneOf(R.AUDIT_SHARE_HOSTS),
    passphrase_protected: isBoolean,
  };
  for (const key of R.AUDIT_DETAIL_KEYS) {
    const check = detail[key];
    if (key in row && check !== undefined && !check(row[key])) return `audit row: ${key} rule`;
  }
  if (!event.startsWith("tailplan.") || !R.AUDIT_NAME_RE.test(event.slice(9))) {
    return "audit row: event name";
  }
  const outcomeOk =
    (row["outcome"] === "success" && row["error_type"] === "") ||
    (row["outcome"] === "error" && oneOf(R.AUDIT_ERROR_TYPES)(row["error_type"]));
  if (!outcomeOk) return "audit row: outcome";
  return targetId !== "" && !(hashed ? R.HEX16_RE : R.AUDIT_ID_RE).test(targetId)
    ? "audit row: target_id"
    : undefined;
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
