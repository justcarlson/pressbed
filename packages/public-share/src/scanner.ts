/**
 * The pre-publish scanner. It reads every page that will leave the machine and blocks a publish
 * when it finds a secret or a private network detail.
 *
 * Two kinds of rule:
 *   - `credential` rules (keys, tokens, passwords) never have an override.
 *   - `topology` rules (private hosts, internal IPs, home paths) block a public (Mode 2) publish.
 *     An E2EE (Mode 1) publish may allow one finding with the exact token `<rule>:<hash8>`, where
 *     `hash8` is the first 8 hex characters of the SHA-256 of the matched value.
 *
 * A diagnostic holds the rule, `hash8`, line and page. It never holds the matched value.
 */
import { Effect, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { sha256Hex } from "./crypto.ts";
import { ScanBlockedError } from "./schema.ts";

export type RuleKind = "credential" | "topology";
export type ScanMode = "e2ee" | "public";

export interface ScanRule {
  readonly id: string;
  readonly kind: RuleKind;
  /** Must carry the `g` flag. */
  readonly pattern: RegExp;
}

export interface Finding {
  readonly rule: string;
  readonly kind: RuleKind;
  readonly hash8: string;
  readonly line: number;
  readonly page: string;
}

const credential = (id: string, pattern: RegExp): ScanRule => ({ id, kind: "credential", pattern });
const topology = (id: string, pattern: RegExp): ScanRule => ({ id, kind: "topology", pattern });

export const CREDENTIAL_RULES: ReadonlyArray<ScanRule> = [
  credential("pem-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/gu),
  credential("pressbed-token", /\b(?:pb|tp)_[A-Za-z0-9_-]{16,}/gu),
  credential("cloudflare-token", /\b(?:cfp|cfut)_[A-Za-z0-9_-]{16,}/gu),
  credential("infisical-token", /\bst\.[A-Za-z0-9._-]{20,}/gu),
  credential(
    "provider-key",
    new RegExp(
      [
        String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
        String.raw`\bgh[pousr]_[A-Za-z0-9]{30,}`,
        String.raw`\bgithub_pat_[A-Za-z0-9_]{50,}`,
        String.raw`\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}`,
        String.raw`\bxox[baprs]-[A-Za-z0-9-]{10,}`,
        String.raw`\b[rs]k_live_[0-9A-Za-z]{16,}`,
      ].join("|"),
      "gu",
    ),
  ),
  credential("jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu),
];

const NOT_PATH = String.raw`(?<![A-Za-z0-9_.-])`;

export const TOPOLOGY_RULES: ReadonlyArray<ScanRule> = [
  topology("tailnet-host", /\b[a-z0-9][a-z0-9.-]*\.ts\.net\b/giu),
  topology("cgnat-ip", /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/gu),
  topology("tailscale-ipv6", /\bfd7a:115c:a1e0:[0-9a-f:]*/giu),
  topology("ipv6-ula", /\bf[cd][0-9a-f]{2}:(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}/giu),
  topology(
    "private-ip",
    /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/gu,
  ),
  topology(
    "local-path",
    new RegExp(
      [
        String.raw`\bfile:\/\/\/[^\s"'<>]*`,
        String.raw`${NOT_PATH}\/home\/[a-z_][a-z0-9_.-]*\/`,
        String.raw`${NOT_PATH}\/Users\/[A-Za-z0-9_.-]+\/`,
        String.raw`${NOT_PATH}\/srv\/[^\s"'<>]*`,
        String.raw`${NOT_PATH}\/etc\/mcp\/[^\s"'<>]*`,
      ].join("|"),
      "gu",
    ),
  ),
  topology(
    "infisical-path",
    new RegExp(
      String.raw`${NOT_PATH}(?:\/(?:ALCHEMY|TAILPLAN|PRESSBED_PUBLIC|PRESSBED|TELEMETRY)(?![A-Za-z0-9_])(?:\/[A-Za-z0-9_.-]+)*|[Ss]hared\/dev\b)`,
      "gu",
    ),
  ),
];

export const DEFAULT_RULES: ReadonlyArray<ScanRule> = [...CREDENTIAL_RULES, ...TOPOLOGY_RULES];

/**
 * The operator's extra rules. The file holds `{ rules: [{ id, kind, pattern | literal }] }`.
 * Any fault fails closed: a publish that cannot trust its rule file does not go out.
 */
const ExtraRulesFile = Schema.Struct({
  rules: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,40}$/u)),
      kind: Schema.Literals(["credential", "topology"]),
      pattern: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      literal: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      flags: Schema.optionalKey(Schema.Literals(["", "i"])),
    }),
  ),
});
const decodeExtraRules = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtraRulesFile));

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

export const parseExtraRules = (
  text: string,
): Effect.Effect<ReadonlyArray<ScanRule>, ScanBlockedError> =>
  decodeExtraRules(text).pipe(
    Effect.mapError(
      () => new ScanBlockedError({ message: "The scanner rules file is not valid.", findings: [] }),
    ),
    Effect.flatMap((file) =>
      Effect.forEach(file.rules, (rule) => {
        const invalid = new ScanBlockedError({
          message: `The scanner rule ${rule.id} is not a valid pattern.`,
          findings: [],
        });
        const source =
          rule.pattern ?? (rule.literal === undefined ? undefined : escapeRegExp(rule.literal));
        return (rule.pattern === undefined) === (rule.literal === undefined) || source === undefined
          ? Effect.fail(invalid)
          : Effect.try({
              try: (): ScanRule => ({
                id: rule.id,
                kind: rule.kind,
                pattern: new RegExp(source, rule.flags === "i" ? "gui" : "gu"),
              }),
              catch: () => invalid,
            });
      }),
    ),
  );

/** Load the rules file named in the config. No path means no extra rules. A bad path fails closed. */
export const loadScannerRules = (
  path: string | undefined,
): Effect.Effect<ReadonlyArray<ScanRule>, ScanBlockedError> =>
  path === undefined
    ? Effect.succeed([])
    : Effect.tryPromise({
        try: () => readFile(path, "utf8"),
        catch: () =>
          new ScanBlockedError({ message: "The scanner rules file cannot be read.", findings: [] }),
      }).pipe(Effect.flatMap(parseExtraRules));

const lineOf = (text: string, index: number): number => {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line += 1;
  return line;
};

/** Every match in every page, in a stable order. Values never leave this function. */
export const findAll = (
  pages: Readonly<Record<string, string>>,
  rules: ReadonlyArray<ScanRule> = DEFAULT_RULES,
): ReadonlyArray<Finding> => {
  const found: Finding[] = [];
  for (const page of Object.keys(pages).sort()) {
    const text = pages[page] ?? "";
    for (const rule of rules) {
      for (const match of text.matchAll(rule.pattern)) {
        found.push({
          rule: rule.id,
          kind: rule.kind,
          hash8: sha256Hex(match[0]).slice(0, 8),
          line: lineOf(text, match.index),
          page,
        });
      }
    }
  }
  return found;
};

export const findingToken = (finding: Pick<Finding, "rule" | "hash8">): string =>
  `${finding.rule}:${finding.hash8}`;

export interface ScanOptions {
  readonly mode: ScanMode;
  /** `<rule>:<hash8>` tokens. Honoured only for topology findings in Mode 1. */
  readonly allowedFindings?: ReadonlyArray<string> | undefined;
  readonly rules?: ReadonlyArray<ScanRule> | undefined;
}

export interface ScanReport {
  /** Topology findings that an override let through. */
  readonly allowed: ReadonlyArray<Finding>;
  /** Override tokens that matched nothing. They are a sign of a stale command. */
  readonly unusedAllowances: ReadonlyArray<string>;
}

export const scanPages = (
  pages: Readonly<Record<string, string>>,
  options: ScanOptions,
): Effect.Effect<ScanReport, ScanBlockedError> => {
  const allowedTokens = new Set(options.mode === "e2ee" ? (options.allowedFindings ?? []) : []);
  const findings = findAll(pages, options.rules ?? DEFAULT_RULES);
  const blocked = findings.filter(
    (finding) => finding.kind === "credential" || !allowedTokens.has(findingToken(finding)),
  );
  if (blocked.length > 0) {
    const credentials = blocked.filter((finding) => finding.kind === "credential").length;
    return Effect.fail(
      new ScanBlockedError({
        message: `The scanner blocked this publish: ${credentials} credential and ${blocked.length - credentials} topology finding(s).`,
        findings: blocked,
      }),
    );
  }
  const allowed = findings.filter((finding) => allowedTokens.has(findingToken(finding)));
  const used = new Set(allowed.map(findingToken));
  return Effect.succeed({
    allowed,
    unusedAllowances: [...allowedTokens].filter((token) => !used.has(token)),
  });
};
