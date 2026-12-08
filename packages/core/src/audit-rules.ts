/**
 * Pure rules behind the audit wide event: patterns, secret shapes, IP normalization and the
 * Pressbed UI enum sets. A port of the helpers in `tailplan_server.py` ("Audit wide events").
 * `schemas.ts` and `audit.ts` both read this file, so it imports neither.
 */
import { isHex } from "@pressbed/ui/color/solve";
import * as T from "@pressbed/ui/color/tokens";
import { isHue, type BundleMeta } from "@pressbed/ui/bundler";
import { PY_SPACE } from "@pressbed/ui/py";
import { isIPv4, isIPv6 } from "node:net";

export const AUDIT_EVENT_VERSION = 1;
export const AUDIT_ACTOR_KINDS = [
  "owner",
  "member",
  "local",
  "api_key",
  "anonymous",
  "system",
  "other",
] as const;
export const AUDIT_TARGET_TYPES = [
  "draft",
  "account",
  "principal",
  "api_key",
  "device_code",
  "other",
] as const;
export const AUDIT_ERROR_TYPES = ["denied", "failure"] as const;
export const AUDIT_METHODS = [
  "oidc",
  "tailscale",
  "tailscale_header",
  "api_key",
  "device",
  "backchannel",
  "sign-out",
  "bootstrap",
] as const;
export const AUDIT_REASONS = [
  "state",
  "provider_error",
  "token",
  "no_matching_rule",
  "invalid_login",
  "scan_blocked",
] as const;
/** The two external share modes: an encrypted link, or a public page. */
export const AUDIT_SHARE_MODES = ["e2ee", "public"] as const;
/** The configured external hosts, by key. */
export const AUDIT_SHARE_HOSTS = ["s", "share"] as const;
export const AUDIT_ACTIONS = [
  "delete",
  "disable",
  "enable",
  "favorite",
  "unfavorite",
  "archive",
  "unarchive",
  "add_tag",
  "remove_tag",
] as const;

/** `client.address` and the other detail keys, in the order the Python row lists them. */
export const AUDIT_DETAIL_KEYS = [
  "client.address",
  "auth_method",
  "reason",
  "action",
  "created",
  "draft_version",
  "visibility",
  "workspace",
  "grant_count",
  "grant_type",
  "grant_role",
  "grant_hash",
  "session_count",
  "item_count",
  "ui_version",
  "ui_theme",
  "ui_accent",
  "ui_viz",
  "ui_css_bytes",
  "custom_css_bytes",
  "has_dark_mode",
  "share_mode",
  "share_host",
  // Never `has_passphrase`: AUDIT_KEY_NAME_RE refuses a key that ends in `passphrase`.
  "passphrase_protected",
] as const;

export const AUDIT_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/u;
export const AUDIT_ID_PATTERN = "[A-Za-z0-9_.:-]{1,80}";
export const AUDIT_NAME_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){0,3}$/u;
export const UI_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/u;
export const HEX16_RE = /^[0-9a-f]{16}$/u;
export const RUN_ID_RE = /^[0-9a-f]{32}$/u;
export const STARTED_AT_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
export const RELEASE_RE = /^[A-Za-z0-9_.-]{1,64}$/u;

const SPACE = `[${PY_SPACE}]`;

/** The redact rules of the log gateway read these as secrets (the `logs` standard, section 3). */
export const AUDIT_SECRET_RE = new RegExp(
  "sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}" +
    "|xox[abeoprs]-[A-Za-z0-9-]{10,}|(?:A3T[A-Z0-9]|AKIA|ASIA)[A-Z0-9]{16}" +
    "|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}" +
    `|[Bb][Ee][Aa][Rr][Ee][Rr]${SPACE}+[A-Za-z0-9._~+/=-]{8,}`,
  "u",
);

export const AUDIT_VALUE_RE = new RegExp(
  `(?:pass|passwd|password|passphrase|pwd|secret|token|key|cookie|authorization)${SPACE.slice(0, -1)}"']*[:=]|COMMAND=`,
  "iu",
);

export const AUDIT_KEY_NAME_RE =
  /(?:pass|passwd|password|passphrase|pwd|secret|token|api[_-]?key|apikey)(?:[_.-]?key|_access_key)?$|(?:cookie|authorization)$/iu;

/** A string that holds an `@`, a secret shape or a "key then : or =" shape must not leave the host. */
export const auditTextIsLeaky = (value: string): boolean =>
  value.includes("@") || AUDIT_SECRET_RE.test(value) || AUDIT_VALUE_RE.test(value);

/** The value when it fits the pattern and holds no secret shape, else none (`keep()` in the standard). */
export const auditKeep = (value: unknown, rx: RegExp = AUDIT_ID_RE): string | undefined =>
  typeof value === "string" &&
  rx.test(value) &&
  !AUDIT_SECRET_RE.test(value) &&
  !AUDIT_VALUE_RE.test(value)
    ? value
    : undefined;

// --- Python string rules ----------------------------------------------------------------------

/** Python `str.casefold()` for identities: full upper-case, lower-case, then fold final sigma. */
export const casefold = (text: string): string =>
  text.toUpperCase().toLowerCase().replaceAll("ς", "σ");

/** Python truthiness for a JSON value. */
export const pyTruthy = (value: unknown): boolean => {
  if (value === undefined || value === null || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value).length > 0;
  }
  return true;
};

// --- IP addresses -----------------------------------------------------------------------------

const parseHextets = (text: string): ReadonlyArray<number> | undefined => {
  // Fold an embedded IPv4 tail into two hextets first.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  let body = text;
  if (tail.includes(".")) {
    if (!isIPv4(tail)) {
      return undefined;
    }
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    body = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = body.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const groups = (part: string): ReadonlyArray<number> =>
    part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16));
  const head = groups(halves[0] ?? "");
  if (halves.length === 1) {
    return head.length === 8 ? head : undefined;
  }
  const rest = groups(halves[1] ?? "");
  const fill = 8 - head.length - rest.length;
  return fill < 1 ? undefined : [...head, ...Array.from({ length: fill }, () => 0), ...rest];
};

/**
 * Python `str(ipaddress.ip_address(value))` for a plain address, else none.
 * A scope id (`fe80::1%eth0`) is free text, so it fails. IPv6 text is lower case and compressed;
 * an IPv4-mapped address keeps its dotted tail, as Python 3.13 and later print it.
 */
export const normalizeIp = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.includes("%")) {
    return undefined;
  }
  if (isIPv4(value)) {
    return value;
  }
  if (!isIPv6(value)) {
    return undefined;
  }
  const words = parseHextets(value);
  if (words === undefined || words.length !== 8) {
    return undefined;
  }
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const [high = 0, low = 0] = words.slice(6);
    return `::ffff:${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  let bestStart = -1;
  let bestLength = 0;
  let start = -1;
  words.forEach((word, index) => {
    if (word === 0) {
      if (start < 0) {
        start = index;
      }
      if (index - start + 1 > bestLength) {
        bestStart = start;
        bestLength = index - start + 1;
      }
    } else {
      start = -1;
    }
  });
  const hex = (items: ReadonlyArray<number>): string => items.map((n) => n.toString(16)).join(":");
  if (bestLength > 1) {
    return `${hex(words.slice(0, bestStart))}::${hex(words.slice(bestStart + bestLength))}`;
  }
  return hex(words);
};

/** A non-negative integer count, never a boolean. */
export const auditCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// --- Pressbed UI enum sets --------------------------------------------------------------------

let themeSet: ReadonlySet<string> | undefined;
let accentSet: ReadonlySet<string> | undefined;
let vizSet: ReadonlySet<string> | undefined;

export const uiThemes = (): ReadonlySet<string> => {
  themeSet ??= new Set([
    ...T.presets().keys(),
    ...Object.keys(T.surfaces()),
    ...Object.keys(T.THEME_ALIASES),
    "custom",
  ]);
  return themeSet;
};

export const uiAccents = (): ReadonlySet<string> => {
  accentSet ??= new Set([
    ...Object.keys(T.accents()),
    ...T.presets().keys(),
    "seed",
    "hue",
    "none",
  ]);
  return accentSet;
};

export const uiViz = (): ReadonlySet<string> => {
  vizSet ??= new Set(Object.keys(T.vizSets()));
  return vizSet;
};

/** The `bundle(...)` metadata fields that reach an audit row. A new bundler key fails here first. */
type Meta = Pick<
  BundleMeta,
  | "uiVersion"
  | "uiTheme"
  | "uiSurface"
  | "uiAccent"
  | "uiViz"
  | "uiCssBytes"
  | "customCssBytes"
  | "hasDarkMode"
>;

/** The UI numbers and enum names for an audit detail. A raw seed, text or HTML never passes. */
export const uiAuditFields = (meta: Meta | null | undefined): Record<string, unknown> => {
  if (meta === null || meta === undefined || Object.keys(meta).length === 0) {
    return {};
  }
  const theme = pyTruthy(meta["uiTheme"]) ? meta["uiTheme"] : meta["uiSurface"];
  let accent = meta["uiAccent"];
  if (typeof accent === "string" && !uiAccents().has(accent)) {
    accent = isHex(accent) ? "seed" : isHue(accent) ? "hue" : "none";
  }
  const knownTheme = typeof theme === "string" && uiThemes().has(theme);
  return {
    uiVersion: meta["uiVersion"],
    uiTheme: knownTheme ? theme : pyTruthy(theme) ? "custom" : null,
    uiAccent: pyTruthy(accent) ? accent : "none",
    uiViz: meta["uiViz"],
    uiCssBytes: meta["uiCssBytes"],
    customCssBytes: meta["customCssBytes"],
    hasDarkMode: meta["hasDarkMode"],
  };
};
