import { describe, expect, it } from "@effect/vitest";
import { Script } from "node:vm";
import { dashboardBundle } from "../../src/dashboard/bundle.ts";

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("dashboard bundle", () => {
  it("is not empty", () => {
    expect(dashboardBundle().byteLength).toBeGreaterThan(10_000);
  });

  it("is the same on every call", () => {
    expect(Buffer.from(dashboardBundle()).equals(Buffer.from(dashboardBundle()))).toBe(true);
  });

  it("has no import or require of a module", () => {
    const code = text(dashboardBundle());
    expect(code).not.toMatch(/\bimport\s*\(/);
    expect(code).not.toMatch(/\bimport\s*[{*"'\w]/);
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/["'`]node:/);
  });

  it("is one IIFE that parses as a script", () => {
    const code = text(dashboardBundle());
    expect(() => new Script(code)).not.toThrow();
    expect(code).toMatch(/^(?:"use strict";)?\(\(\)=>\{/);
  });

  it("keeps the selectors and endpoints that the server page needs", () => {
    const code = text(dashboardBundle());
    for (const needle of [
      "js-ready",
      "#dashboard-root",
      "/dashboard/theme",
      "/dashboard/bulk",
      "data-share-panel",
      "format=json",
    ])
      expect(code).toContain(needle);
  });
});
