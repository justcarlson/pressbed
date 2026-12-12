import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import * as brand from "../src/brand.ts";

describe("brand compatibility", () => {
  // Issued view tokens are signed with this label. A change would invalidate every live token.
  it("keeps the permanent KDF labels", () => {
    assert.strictEqual(brand.kdfPurposeLabel("view"), "tailplan-view-v1");
    assert.strictEqual(new TextDecoder().decode(brand.SESSION_SECRET_LABEL), "tailplan-session-v1");
  });

  // Clients and browsers already hold these names. A rename silently drops every cookie, header
  // and key they send, so each wire-visible value is pinned here as a literal.
  it("keeps the cookie, header, user agent and prefix names that clients hold", () => {
    assert.deepStrictEqual(
      [
        brand.SESSION_COOKIE,
        brand.HOST_SESSION_COOKIE,
        brand.LEGACY_SESSION_COOKIE,
        brand.VIEW_COOKIE,
        brand.LEGACY_VIEW_COOKIE,
        brand.OIDC_COOKIE,
        brand.LEGACY_OIDC_COOKIE,
      ],
      [
        "pressbed_session",
        "__Host-pressbed_session",
        "tailplan_session",
        "pressbed_view",
        "tailplan_view",
        "pressbed_oidc",
        "tailplan_oidc",
      ],
    );
    assert.deepStrictEqual(
      [brand.API_KEY_PREFIX, brand.LEGACY_API_KEY_PREFIX, brand.CONNECT_CODE_PREFIX],
      ["pb_", "tp_", "pbc_"],
    );
    assert.deepStrictEqual(
      [
        brand.ENV_PREFIX,
        brand.LEGACY_ENV_PREFIX,
        brand.CONFIG_DIR_NAME,
        brand.LEGACY_CONFIG_DIR_NAME,
      ],
      ["PRESSBED_", "TAILPLAN_", ".pressbed", ".tailplan"],
    );
    assert.deepStrictEqual(
      [...brand.UI_META_NAMES, ...brand.THEME_META_NAMES, ...brand.CHROME_META_NAMES],
      [
        "pressbed-ui",
        "tailplan-ui",
        "pressbed-theme",
        "tailplan-theme",
        "pressbed-chrome",
        "tailplan-chrome",
      ],
    );
    assert.deepStrictEqual(
      brand.draftResponseHeaders("d1", 4, { contentSha256: "abc", chrome: "on" }),
      [
        ["Pressbed-Draft-Id", "d1"],
        ["Pressbed-Draft-Version", "4"],
        ["Pressbed-Content-SHA256", "abc"],
        ["Pressbed-Chrome", "on"],
        ["X-Tailplan-Draft-Id", "d1"],
        ["X-Tailplan-Draft-Version", "4"],
        ["X-Tailplan-Content-SHA256", "abc"],
        ["X-Tailplan-Chrome", "on"],
        ["X-Postplan-Draft-Id", "d1"],
        ["X-Postplan-Draft-Version", "4"],
      ],
    );
    for (const agent of ["pressbed/1", "tailplan/1", "tailplan-share/1"]) {
      assert.isTrue(brand.isCliUserAgent(agent), agent);
    }
    assert.isFalse(brand.isCliUserAgent("Mozilla/5.0"));
    assert.isFalse(brand.isCliUserAgent(undefined));
  });

  it.effect("warns once per legacy suffix", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const options = {
        environ: { TAILPLAN_X: "v" },
        warn: (message: string) => Effect.sync(() => void warnings.push(message)),
        warnedKeys: new Set<string>(),
      };
      assert.strictEqual(yield* brand.resolveEnv("X", options), "v");
      assert.strictEqual(yield* brand.resolveEnv("X", options), "v");
      assert.deepStrictEqual(warnings, ["TAILPLAN_X is deprecated; use PRESSBED_X instead"]);
    }),
  );

  it("reads the legacy cookie when the new one is missing or empty", () => {
    assert.deepStrictEqual(brand.resolveCookie({ p: "x", l: "y" }, "p", "l"), Option.some("x"));
    assert.deepStrictEqual(brand.resolveCookie({ p: "", l: "y" }, "p", "l"), Option.some("y"));
    assert.isTrue(Option.isNone(brand.resolveCookie({}, "p", "l")));
  });
});
