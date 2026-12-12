/**
 * The Worker's settings go through `resolveEnv`, like the Node server. These tests run the code in
 * Node, so a regression to a private lookup, a thrown conflict, or a `process.stderr` write in a
 * Worker path fails fast, before the slower workerd tests.
 */
import { assert, afterEach, beforeEach, describe, it, vi } from "@effect/vitest";
import { resetEnvWarnings } from "@pressbed/core/brand";
import { PALETTE_IDS } from "@pressbed/server/portable";

import { accessSettings, auditHmacKey, configProblem, serverConfigFromEnv } from "../src/env.ts";

const TOKEN = "upload-token-0123456789";

describe("Worker env", () => {
  beforeEach(() => {
    resetEnvWarnings();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("accepts a plain token and trims padded values", () => {
    const environ = {
      PRESSBED_TOKEN: `  ${TOKEN}\n`,
      PRESSBED_BASE_URL: " https://pressbed.example.test/ ",
      PRESSBED_ACCESS_TEAM: " https://team.cloudflareaccess.com/ ",
      PRESSBED_ACCESS_AUD: " aud-tag ",
      PRESSBED_ALLOWED_LOGINS: " A@example.com , ,b@example.com ",
      PRESSBED_AUDIT_HMAC_KEY: "  hmac  ",
    };
    assert.isUndefined(configProblem(environ));
    const config = serverConfigFromEnv(environ);
    assert.strictEqual(config.token, TOKEN);
    assert.strictEqual(config.baseUrl, "https://pressbed.example.test");
    assert.deepStrictEqual([...config.allowedLogins], ["a@example.com", "b@example.com"]);
    assert.deepStrictEqual(accessSettings(environ), {
      team: "team.cloudflareaccess.com",
      audience: "aud-tag",
    });
    assert.strictEqual(auditHmacKey(environ), "hmac");
  });

  it("reads the site title and the accent palette like the Node server", () => {
    const defaults = serverConfigFromEnv({ PRESSBED_TOKEN: TOKEN });
    assert.strictEqual(defaults.siteTitle, "Pressbed");
    assert.strictEqual(defaults.accentPalette, "");
    const palette = PALETTE_IDS[0] ?? "";
    assert.notStrictEqual(palette, "");
    const set = {
      PRESSBED_TOKEN: TOKEN,
      PRESSBED_SITE_TITLE: `  Team notes ${"x".repeat(80)} `,
      PRESSBED_ACCENT_PALETTE: ` ${palette.toUpperCase()} `,
    };
    assert.isUndefined(configProblem(set));
    const config = serverConfigFromEnv(set);
    assert.strictEqual(config.siteTitle.length, 60);
    assert.isTrue(config.siteTitle.startsWith("Team notes"));
    assert.strictEqual(config.accentPalette, palette);
    // A palette that does not exist stops the start, as it does on Node.
    assert.include(
      configProblem({ PRESSBED_TOKEN: TOKEN, PRESSBED_ACCENT_PALETTE: "no-such-palette" }) ?? "",
      "PRESSBED_ACCENT_PALETTE",
    );
  });

  it("treats a blank PRESSBED_ value as unset, so the legacy name is not masked", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const environ = { PRESSBED_TOKEN: "   ", TAILPLAN_TOKEN: TOKEN };
    assert.isUndefined(configProblem(environ));
    assert.strictEqual(serverConfigFromEnv(environ).token, TOKEN);
    assert.isAbove(warn.mock.calls.length, 0);
  });

  it("warns about a legacy name through the console, never through process.stderr", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    assert.isUndefined(configProblem({ TAILPLAN_TOKEN: TOKEN }));
    assert.deepStrictEqual(warn.mock.calls, [
      ["TAILPLAN_TOKEN is deprecated; use PRESSBED_TOKEN instead"],
    ]);
    assert.strictEqual(stderr.mock.calls.length, 0);
  });

  it("returns a configuration error, not a defect, when two names disagree", () => {
    const problem = configProblem({
      PRESSBED_TOKEN: TOKEN,
      TAILPLAN_TOKEN: "other-token-0123456789",
    });
    assert.isString(problem);
    assert.include(problem ?? "", "PRESSBED_TOKEN");
    assert.include(problem ?? "", "TAILPLAN_TOKEN");
    assert.notInclude(problem ?? "", TOKEN);
  });

  it("names a conflict in any setting, such as the audit key", () => {
    const problem = configProblem({
      PRESSBED_TOKEN: TOKEN,
      PRESSBED_AUDIT_HMAC_KEY: "one",
      TAILPLAN_AUDIT_HMAC_KEY: "two",
    });
    assert.include(problem ?? "", "PRESSBED_AUDIT_HMAC_KEY");
  });

  it("still reports the existing problems", () => {
    assert.include(configProblem({}) ?? "", "PRESSBED_TOKEN is not set");
    assert.include(
      configProblem({ PRESSBED_TOKEN: TOKEN, PRESSBED_SESSION_SECRET: TOKEN }) ?? "",
      "must differ",
    );
    assert.include(
      configProblem({ PRESSBED_TOKEN: TOKEN, PRESSBED_ACCESS_TEAM: "team.example.test" }) ?? "",
      "PRESSBED_ACCESS_AUD",
    );
    assert.include(
      configProblem({ PRESSBED_TOKEN: TOKEN, PRESSBED_PREVIEW_RENDERER: "next-v3" }) ?? "",
      "PRESSBED_PREVIEW_RENDERER",
    );
  });
});
