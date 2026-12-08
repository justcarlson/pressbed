import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { sha256Hex } from "../src/crypto.ts";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findAll,
  findingToken,
  loadScannerRules,
  parseExtraRules,
  scanPages,
} from "../src/scanner.ts";

// Seeds are assembled at run time so no literal in this file looks like a live secret.
const seed = (...parts: ReadonlyArray<string>): string => parts.join("");

const CREDENTIAL_SEEDS: ReadonlyArray<readonly [rule: string, value: string]> = [
  ["pem-key", seed("-----BEGIN ", "RSA PRIVATE", " KEY-----")],
  ["pem-key", seed("-----BEGIN ", "PRIVATE", " KEY-----")],
  ["pressbed-token", seed("pb", "_", "a1B2c3D4e5F6g7H8i9")],
  ["pressbed-token", seed("tp", "_", "a1B2c3D4e5F6g7H8i9")],
  ["cloudflare-token", seed("cfp", "_", "a1B2c3D4e5F6g7H8i9")],
  ["cloudflare-token", seed("cfut", "_", "a1B2c3D4e5F6g7H8i9")],
  ["infisical-token", seed("st", ".", "a1b2c3d4e5f6a1b2c3d4e5f6")],
  ["provider-key", seed("AKIA", "ABCDEFGHIJKLMNOP")],
  ["provider-key", seed("ghp", "_", "a".repeat(36))],
  ["provider-key", seed("gho", "_", "a".repeat(36))],
  ["provider-key", seed("github", "_pat_", "a".repeat(60))],
  ["provider-key", seed("sk-", "ant-", "api03-", "a".repeat(24))],
  ["provider-key", seed("sk-", "b".repeat(40))],
  ["provider-key", seed("xox", "b-", "1234567890-abcdefghij")],
  ["provider-key", seed("sk", "_live_", "a1b2c3d4e5f6g7h8i9")],
  ["jwt", seed("eyJ", "hbGciOiJIUzI1NiJ9", ".eyJ", "zdWIiOiIxMjM0NTY3", ".c2lnbmF0dXJlMTIzNDU")],
];

const TOPOLOGY_SEEDS: ReadonlyArray<readonly [rule: string, value: string]> = [
  ["tailnet-host", "box.internal.ts.net"],
  ["cgnat-ip", "100.64.0.1"],
  ["cgnat-ip", "100.127.255.254"],
  ["tailscale-ipv6", "fd7a:115c:a1e0:ab12:4843:cd96:6200:1"],
  ["ipv6-ula", "fc00::1"],
  ["ipv6-ula", "fd12:3456:789a::1"],
  ["private-ip", "192.168.4.20"],
  ["private-ip", "10.0.0.7"],
  ["private-ip", "172.20.1.1"],
  ["local-path", "file:///etc/hosts"],
  ["local-path", "/home/alice/projects"],
  ["local-path", "/Users/bob/Desktop"],
  ["local-path", "/srv/data/site"],
  ["local-path", "/etc/mcp/servers.json"],
  ["infisical-path", "/ALCHEMY"],
  ["infisical-path", "/TAILPLAN/tokens"],
  ["infisical-path", "/PRESSBED_PUBLIC"],
  ["infisical-path", "Shared/dev"],
];

const html = (body: string): Record<string, string> => ({
  "index.html": `<p>line one</p>\n<p>${body}</p>`,
});

describe("scanner seeded faults", () => {
  for (const [rule, value] of CREDENTIAL_SEEDS) {
    it.effect(`blocks a ${rule} credential in both modes, with no override`, () =>
      Effect.gen(function* () {
        const pages = html(value);
        const found = findAll(pages).filter((finding) => finding.rule === rule);
        expect(found.length).toBeGreaterThan(0);
        const token = findingToken(found[0]!);
        for (const mode of ["e2ee", "public"] as const) {
          const error = yield* Effect.flip(scanPages(pages, { mode, allowedFindings: [token] }));
          expect(error.findings.some((finding) => finding.rule === rule)).toBe(true);
        }
      }),
    );
  }

  for (const [rule, value] of TOPOLOGY_SEEDS) {
    it.effect(`blocks ${rule} "${value}" in Mode 2 even with an override`, () =>
      Effect.gen(function* () {
        const pages = html(value);
        const found = findAll(pages).filter((finding) => finding.rule === rule);
        expect(found.length).toBeGreaterThan(0);
        const token = findingToken(found[0]!);
        const error = yield* Effect.flip(
          scanPages(pages, { mode: "public", allowedFindings: [token] }),
        );
        expect(error.findings.some((finding) => finding.rule === rule)).toBe(true);
      }),
    );

    it.effect(`allows ${rule} "${value}" in Mode 1 only with the exact token`, () =>
      Effect.gen(function* () {
        const pages = html(value);
        // One value can trip more than one rule (a tailnet name also ends in `.internal`).
        const found = findAll(pages);
        expect(found.some((finding) => finding.rule === rule)).toBe(true);
        const tokens = [...new Set(found.map(findingToken))];
        const blocked = yield* Effect.flip(scanPages(pages, { mode: "e2ee" }));
        expect(blocked.findings.length).toBeGreaterThan(0);
        const wrong = yield* Effect.flip(
          scanPages(pages, { mode: "e2ee", allowedFindings: [`${rule}:00000000`] }),
        );
        expect(wrong.findings.length).toBeGreaterThan(0);
        const report = yield* scanPages(pages, { mode: "e2ee", allowedFindings: tokens });
        expect(report.allowed.length).toBe(found.length);
        expect(report.unusedAllowances).toEqual([]);
      }),
    );
  }
});

describe("scanner diagnostics", () => {
  it.effect("report rule, hash8, line and page, never the value", () =>
    Effect.gen(function* () {
      const value = seed("AKIA", "ABCDEFGHIJKLMNOP");
      const error = yield* Effect.flip(scanPages(html(value), { mode: "public" }));
      expect(error.findings).toEqual([
        {
          rule: "provider-key",
          kind: "credential",
          hash8: sha256Hex(value).slice(0, 8),
          line: 2,
          page: "index.html",
        },
      ]);
      expect(JSON.stringify(error)).not.toContain(value);
    }),
  );

  it.effect("passes clean public text, including example hosts", () =>
    Effect.gen(function* () {
      const report = yield* scanPages(
        { "index.html": "<p>See https://docs.example.test/page and 203.0.113.9 for details.</p>" },
        { mode: "public" },
      );
      expect(report.allowed).toEqual([]);
    }),
  );

  it.effect("flags an override that matches nothing", () =>
    Effect.gen(function* () {
      const report = yield* scanPages(
        { "a.html": "<p>clean</p>" },
        { mode: "e2ee", allowedFindings: ["private-ip:deadbeef"] },
      );
      expect(report.unusedAllowances).toEqual(["private-ip:deadbeef"]);
    }),
  );

  it.effect("scans every page and names the page that holds the finding", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        scanPages(
          { "a.html": "<p>ok</p>", "b/c.html": "<p>host 10.1.2.3</p>" },
          { mode: "public" },
        ),
      );
      expect(error.findings.map((finding) => finding.page)).toEqual(["b/c.html"]);
    }),
  );
});

describe("operator rules file", () => {
  it.effect("adds a custom rule that blocks", () =>
    Effect.gen(function* () {
      const rules = yield* parseExtraRules(
        JSON.stringify({
          rules: [{ id: "codename", kind: "credential", pattern: "project-nightjar" }],
        }),
      );
      const error = yield* Effect.flip(
        scanPages({ "a.html": "<p>project-nightjar</p>" }, { mode: "e2ee", rules }),
      );
      expect(error.findings[0]?.rule).toBe("codename");
    }),
  );

  it.effect("rejects a bad pattern and bad JSON", () =>
    Effect.gen(function* () {
      const badPattern = yield* Effect.flip(
        parseExtraRules(
          JSON.stringify({ rules: [{ id: "oops", kind: "topology", pattern: "(" }] }),
        ),
      );
      expect(badPattern.message).toContain("oops");
      const badJson = yield* Effect.flip(parseExtraRules("not json"));
      expect(badJson.message).toContain("not valid");
    }),
  );

  it.effect("adds a literal rule", () =>
    Effect.gen(function* () {
      const rules = yield* parseExtraRules(
        JSON.stringify({ rules: [{ id: "codename", kind: "topology", literal: "a.b (x)" }] }),
      );
      const error = yield* Effect.flip(
        scanPages({ "a.html": "<p>see a.b (x) now</p>" }, { mode: "public", rules }),
      );
      expect(error.findings[0]?.rule).toBe("codename");
      const clean = yield* scanPages(
        { "a.html": "<p>see aXb (x) now</p>" },
        { mode: "public", rules },
      );
      expect(clean.allowed).toEqual([]);
    }),
  );

  it.effect('honours "flags": "i" and ignores unknown metadata keys', () =>
    Effect.gen(function* () {
      const rules = yield* parseExtraRules(
        JSON.stringify({
          rules: [
            {
              id: "codename",
              kind: "topology",
              pattern: "project-nightjar",
              flags: "i",
              reason: "r",
              example: "e",
            },
            { id: "exact-case", kind: "topology", pattern: "falcon", flags: "" },
          ],
        }),
      );
      for (const text of ["Project-Nightjar", "PROJECT-NIGHTJAR", "project-nightjar"]) {
        const found = findAll({ "a.html": `<p>${text}</p>` }, rules).filter(
          (finding) => finding.rule === "codename",
        );
        expect(found.length).toBe(1);
      }
      expect(findAll({ "a.html": "<p>FALCON</p>" }, rules)).toEqual([]);
      expect(findAll({ "a.html": "<p>falcon</p>" }, rules).length).toBe(1);
      const badFlags = yield* Effect.flip(
        parseExtraRules(
          JSON.stringify({ rules: [{ id: "oops", kind: "topology", pattern: "a", flags: "s" }] }),
        ),
      );
      expect(badFlags.message).toContain("not valid");
    }),
  );

  it.effect("rejects a rule with both or neither of pattern and literal", () =>
    Effect.gen(function* () {
      for (const rule of [
        { id: "both", kind: "topology", pattern: "a", literal: "a" },
        { id: "none", kind: "topology" },
      ]) {
        const failure = yield* Effect.flip(parseExtraRules(JSON.stringify({ rules: [rule] })));
        expect(failure.message).toContain(rule.id);
      }
    }),
  );

  it.effect(
    "fails closed when the configured file is missing or invalid, and loads a good one",
    () =>
      Effect.gen(function* () {
        const dir = tmpdir();
        const missing = yield* Effect.flip(loadScannerRules(join(dir, "pb-no-such-rules.json")));
        expect(missing.message).toContain("cannot be read");
        const badFile = join(dir, `pb-bad-rules-${process.pid}.json`);
        writeFileSync(badFile, "{ not json");
        const invalid = yield* Effect.flip(loadScannerRules(badFile));
        expect(invalid.message).toContain("not valid");
        const goodFile = join(dir, `pb-good-rules-${process.pid}.json`);
        writeFileSync(
          goodFile,
          JSON.stringify({ rules: [{ id: "codename", kind: "credential", literal: "nightjar" }] }),
        );
        const rules = yield* loadScannerRules(goodFile);
        expect(rules.map((rule) => rule.id)).toEqual(["codename"]);
        expect(yield* loadScannerRules(undefined)).toEqual([]);
      }),
  );
});
