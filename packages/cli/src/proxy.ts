/**
 * Proxy choice for one request, from the standard environment variables: `HTTPS_PROXY` for an
 * `https:` target, `HTTP_PROXY` for an `http:` target, and `NO_PROXY` to skip the proxy. A lower
 * case name works too; the upper case name wins.
 */
import { Option } from "effect";
import { BlockList, isIP } from "node:net";
import { tryOption } from "./base.ts";

export interface Proxy {
  readonly url: URL;
  /** The `Proxy-Authorization` value, when the proxy URL holds credentials. */
  readonly authorization: string | undefined;
}

type Environment = Readonly<Record<string, string | undefined>>;

const decoded = (text: string): string =>
  Option.getOrElse(
    tryOption(() => decodeURIComponent(text)),
    () => text,
  );

const pick = (env: Environment, name: string): string => {
  const upper = env[name.toUpperCase()];
  return upper !== undefined && upper !== "" ? upper : (env[name.toLowerCase()] ?? "");
};

const unbracket = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const portOf = (url: URL): string =>
  url.port !== "" ? url.port : url.protocol === "https:" ? "443" : "80";

/** Split `host`, `host:port`, `[v6]` and `[v6]:port`. A bare IPv6 address has no port. */
const splitHostPort = (entry: string): { readonly host: string; readonly port: string } => {
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end < 0) return { host: entry, port: "" };
    return { host: entry.slice(1, end), port: entry.slice(end + 1).replace(/^:/u, "") };
  }
  const colon = entry.indexOf(":");
  if (colon < 0 || colon !== entry.lastIndexOf(":")) return { host: entry, port: "" };
  return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
};

const inCidr = (host: string, cidr: string): boolean => {
  const [base = "", bits = ""] = cidr.split("/");
  const family = isIP(base);
  const prefix = Number(bits);
  const max = family === 4 ? 32 : 128;
  if (family === 0 || bits === "" || !Number.isInteger(prefix) || prefix < 0 || prefix > max)
    return false;
  const target = isIP(host);
  if (target !== family) return false;
  const list = new BlockList();
  list.addSubnet(base, prefix, family === 4 ? "ipv4" : "ipv6");
  return list.check(host, family === 4 ? "ipv4" : "ipv6");
};

const entryMatches = (entry: string, host: string, port: string): boolean => {
  if (entry === "*") return true;
  if (entry.includes("/")) return inCidr(host, unbracket(entry));
  const want = splitHostPort(entry);
  if (want.port !== "" && want.port !== port) return false;
  const name = want.host.replace(/^\*?\./u, "").toLowerCase();
  if (name === "") return false;
  return host === name || (isIP(host) === 0 && host.endsWith(`.${name}`));
};

/** True when `NO_PROXY` says to reach `target` directly. */
export const bypassesProxy = (target: URL, noProxy: string): boolean => {
  const host = unbracket(target.hostname).toLowerCase();
  const port = portOf(target);
  return noProxy
    .split(/[\s,]+/u)
    .filter((entry) => entry !== "")
    .some((entry) => entryMatches(entry, host, port));
};

/** The proxy for `target`, or none when the variables are unset, bad or `NO_PROXY` matches. */
export const proxyFor = (target: URL, env: Environment = process.env): Proxy | undefined => {
  const secure = target.protocol === "https:";
  const raw = pick(env, secure ? "HTTPS_PROXY" : "HTTP_PROXY");
  if (raw === "" || bypassesProxy(target, pick(env, "NO_PROXY"))) return undefined;
  const text = raw.includes("://") ? raw : `http://${raw}`;
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:"))
    return undefined;
  const user = decoded(url.username);
  const password = decoded(url.password);
  return {
    url,
    authorization:
      user === "" && password === ""
        ? undefined
        : `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`,
  };
};
