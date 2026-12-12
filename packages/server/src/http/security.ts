/**
 * Signing, redirect and parsing helpers for the HTTP layer.
 *
 * Port of the pure helpers in `tailplan_server.py`: signed cookies, the permanent session KDF,
 * the `next=` allow-list, auth mode and grant parsing. Every function here is synchronous and free
 * of I/O.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { Brand, Schemas } from "@pressbed/core";
import { Option, Schema } from "effect";

// --- Constants ---------------------------------------------------------------------------------

export const DEVICE_CODE_TTL = 600;
export const DEVICE_POLL_INTERVAL = 5;
export const DEVICE_KEY_TTL = 90 * 86_400;
export const VIEW_TOKEN_TTL = 3600;
export const OIDC_FLOW_TTL = 600;
export const DEFAULT_SESSION_TTL = 7 * 86_400;
export const MIN_SESSION_TTL = 300;
export const MAX_SESSION_TTL = 90 * 86_400;
export const MAX_REQUEST_BYTES = 512 * 1024 * 6 + 64 * 1024;
export const MAX_CONTROL_BYTES = 65_536;
export const DEFAULT_MAX_HANDLERS = 32;
export const DEFAULT_READ_TIMEOUT = 10;
export const MAX_UPLOAD_GRANTS = 100;
export const DASHBOARD_THEMES = ["light", "dark", "system"] as const;

export const WORKSPACE_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const DRAFT_ID_RE = /^[a-z0-9]{6,32}$/;
export const DRAFT_REF_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const SAFE_QUERY_RE = /^[A-Za-z0-9._~!$&'()*+,;=:@/?%[\]-]*$/;
export const SOURCE_ROUTE_RE = /^\/api\/drafts\/([a-z0-9][a-z0-9-]{1,39})\/source$/;
export const PREVIEW_ROUTE_RE =
  /^\/d\/([a-z0-9][a-z0-9-]{1,39})(?:\/v\/([1-9][0-9]{0,8}))?\/(share|preview\.png)\/?$/;
export const TS_NET_HOST_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/;

export const DRAFT_ACTIONS = [
  "disable",
  "enable",
  "delete",
  "favorite",
  "unfavorite",
  "archive",
  "unarchive",
  "tags",
  "sharing",
  "sharing/grants",
  "sharing/revoke",
  "share",
  "public-shares",
] as const;

/** A reserved action name is never a draft ref, so an action path cannot be read as a ref. */
export const DASHBOARD_DRAFT_RE = new RegExp(
  "^/dashboard/drafts/(?!(?:disable|enable|delete|favorite|unfavorite|archive|unarchive|tags|sharing|share|public-shares)(?:/|$))" +
    "([a-z0-9][a-z0-9-]{1,39})(?:/(" +
    DRAFT_ACTIONS.join("|") +
    "))?$",
);

/** The job poll and the revoke of one internet link, under a draft of the dashboard. */
export const DASHBOARD_PUBLIC_SHARE_RE = new RegExp(
  "^/dashboard/drafts/([a-z0-9][a-z0-9-]{1,39})/public-shares/" +
    "(?:jobs/([A-Za-z0-9_-]{16,32})|([A-Za-z0-9_-]{22})/revoke)$",
);

export const SANDBOX_LIMITS: ReadonlyArray<string> = [
  "script src (external scripts)",
  "fetch, XHR, WebSocket, and EventSource",
  "localStorage, sessionStorage, indexedDB, and cookies",
  "alert, confirm, and prompt",
  "workers",
  "forms",
  "iframes, embeds, and objects",
  "meta refresh",
];

export const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

// --- Signing -----------------------------------------------------------------------------------

const hmacHex = (key: string | Uint8Array, message: string | Uint8Array): string =>
  createHmac("sha256", key).update(message).digest("hex");

/** Constant-time equality of two strings; false on a length mismatch. */
export const constantTimeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Python `json.dumps(..., separators=(",", ":"))` with `ensure_ascii=True`. */
export const compactJson = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[\u007f-￿]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

export const signedValue = (payload: Record<string, unknown>, secret: string): string => {
  const encoded = Buffer.from(compactJson(payload), "utf8").toString("base64url");
  return `${encoded}.${hmacHex(secret, encoded)}`;
};

export const readSigned = (
  value: string,
  secret: string,
  nowSeconds: number = Date.now() / 1000,
): Record<string, unknown> | undefined => {
  const split = value.lastIndexOf(".");
  if (split < 0) {
    return undefined;
  }
  const encoded = value.slice(0, split);
  const signature = value.slice(split + 1);
  if (!constantTimeEqual(signature, hmacHex(secret, encoded))) {
    return undefined;
  }
  const payload = Option.getOrUndefined(
    parseJson(Buffer.from(encoded, "base64url").toString("utf8")),
  );
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const expires = record["expires"];
  if (typeof expires !== "number" || !Number.isInteger(expires)) {
    return undefined;
  }
  return expires > nowSeconds ? record : undefined;
};

/** Python `json.loads`: the parsed value, or `None` for text that is not JSON. */
export const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Return the cookie signing key bound to, but not equal to, the upload token. */
export const deriveSessionSecret = (uploadToken: string): string =>
  hmacHex(uploadToken, Brand.SESSION_SECRET_LABEL);

/** Derive a separate signing key for one cookie or token type. */
export const purposeSecret = (secret: string, purpose: string): string =>
  hmacHex(secret, Brand.kdfPurposeLabel(purpose));

// --- Redirect targets --------------------------------------------------------------------------

const NEXT_EXACT = new Set(["/dashboard", "/cli/auth", "/cli/activate", "/connect"]);
const NEXT_PREFIXES = ["/dashboard/", "/cli/auth/", "/d/", "/f/"] as const;

const lenientUnquote = (text: string): string =>
  text.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/**
 * Return a relative path under a known Pressbed root, or the default.
 *
 * Refuses schemes, `//` hosts, backslashes, control characters, encoded separators and dot
 * segments.
 */
export const safeNextPath = (value: unknown, fallback: string = "/dashboard"): string => {
  if (typeof value !== "string" || value.length > 512 || !/^\p{ASCII}*$/u.test(value)) {
    return fallback;
  }
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value.includes("#")
  ) {
    return fallback;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) {
      return fallback;
    }
  }
  const mark = value.indexOf("?");
  const path = mark < 0 ? value : value.slice(0, mark);
  const query = mark < 0 ? "" : value.slice(mark + 1);
  const lowered = path.toLowerCase();
  if (lowered.includes("%2f") || lowered.includes("%5c") || lowered.includes("%00")) {
    return fallback;
  }
  if (
    lenientUnquote(path)
      .split("/")
      .some((segment) => segment === "." || segment === "..")
  ) {
    return fallback;
  }
  if (!NEXT_EXACT.has(path) && !NEXT_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return fallback;
  }
  if (query !== "" && !SAFE_QUERY_RE.test(query)) {
    return fallback;
  }
  return value;
};

// --- Parsing -----------------------------------------------------------------------------------

/** Normalize a comma-separated login list into lowercase, non-empty names. */
export const parseAllowedLogins = (value: string | undefined): ReadonlySet<string> =>
  new Set(
    (value ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== ""),
  );

export type ParsedModes =
  | { readonly ok: true; readonly modes: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string };

export const parseAuthModes = (value: string | undefined, oidc: boolean): ParsedModes => {
  if (value === undefined || value.trim() === "") {
    return { ok: true, modes: oidc ? ["oidc", "api_key"] : ["api_key", "tailscale"] };
  }
  const modes = [
    ...new Set(
      value
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item !== ""),
    ),
  ];
  const known: ReadonlyArray<string> = Schemas.AUTH_MODES;
  const unknown = modes.filter((mode) => !known.includes(mode));
  return unknown.length > 0
    ? { ok: false, error: `unknown auth modes: ${unknown.join(", ")}` }
    : { ok: true, modes };
};

export interface UploadGrant {
  readonly type: string;
  readonly value: string;
  readonly role: string;
}

export type ParsedGrants =
  | { readonly ok: true; readonly grants: ReadonlyArray<UploadGrant> }
  | { readonly ok: false; readonly error: string };

/** Return the normalized grants from an upload, or an error message. */
export const uploadGrants = (value: unknown): ParsedGrants => {
  if (!Array.isArray(value)) {
    return { ok: false, error: "grants must be a list." };
  }
  if (value.length > MAX_UPLOAD_GRANTS) {
    return { ok: false, error: `An upload can carry at most ${MAX_UPLOAD_GRANTS} grants.` };
  }
  const result = new Map<string, UploadGrant>();
  for (const item of value as ReadonlyArray<unknown>) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, error: "Each grant needs type, value, and an optional role." };
    }
    const record = item as Record<string, unknown>;
    if (Object.keys(record).some((key) => key !== "type" && key !== "value" && key !== "role")) {
      return { ok: false, error: "Each grant needs type, value, and an optional role." };
    }
    const normalized = Schemas.normalizeGrant(record["type"], record["value"]);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error };
    }
    const rawRole = record["role"];
    const role =
      rawRole === undefined ||
      rawRole === null ||
      rawRole === "" ||
      rawRole === 0 ||
      rawRole === false
        ? "viewer"
        : rawRole;
    const roles: ReadonlyArray<unknown> = Schemas.GRANT_ROLES;
    if (!roles.includes(role)) {
      return { ok: false, error: "Grant role must be viewer or editor." };
    }
    const type = String(record["type"]);
    result.set(`${type}\u0000${normalized.value}`, {
      type,
      value: normalized.value,
      role: String(role),
    });
  }
  return { ok: true, grants: [...result.values()] };
};

/** Parse a `Cookie` header into every value of every name, in order of appearance. */
export const parseCookieValues = (
  header: string | undefined,
): Readonly<Record<string, ReadonlyArray<string>>> => {
  const cookies: Record<string, Array<string>> = Object.create(null) as Record<
    string,
    Array<string>
  >;
  if (header === undefined) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    if (name === "") {
      continue;
    }
    let value = part.slice(index + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    (cookies[name] ??= []).push(value);
  }
  return cookies;
};

/** Parse a `Cookie` header into a name to value record. First occurrence wins. */
export const parseCookies = (header: string | undefined): Record<string, string> =>
  Object.fromEntries(
    Object.entries(parseCookieValues(header)).flatMap(([name, values]) =>
      values[0] === undefined ? [] : [[name, values[0]] as const],
    ),
  );

/** Derive the `https://host` origin from a validated `*.ts.net` host header value. */
export const tsNetOrigin = (host: string | undefined): string | undefined => {
  if (host === undefined || host.length > 253 || !/^\p{ASCII}*$/u.test(host)) {
    return undefined;
  }
  const cleaned = host.trim().toLowerCase().replace(/\.$/, "");
  return TS_NET_HOST_RE.test(cleaned) ? `https://${cleaned}` : undefined;
};
