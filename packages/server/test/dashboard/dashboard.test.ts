import { describe, expect, it } from "@effect/vitest";
import { Script } from "node:vm";
import { gzipSync } from "node:zlib";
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
    expect(code).not.toMatch(/\bimport\s*[{*"']|\bimport\s+\w+\s+from\b/);
    expect(code).not.toMatch(/\brequire\s*\(/);
    // effect probes `process.getBuiltinModule("node:...")` at run time; that is no static import.
    expect(code).not.toMatch(/(?:\bfrom|\bimport|\brequire\()\s*["'`]node:/);
  });

  it("is one IIFE that parses as a script", () => {
    const code = text(dashboardBundle());
    expect(() => new Script(code)).not.toThrow();
    expect(code).toMatch(/^(?:"use strict";)?\(\(\)=>\{/);
  });

  it("keeps the selectors and endpoints that the server page needs", () => {
    const code = text(dashboardBundle());
    for (const needle of [
      "/dashboard/theme",
      "/dashboard/bulk",
      "sharing/grants",
      "sharing/revoke",
      // The management app: `entry.ts` hydrates it when these ids are on the page.
      "pb-app",
      "pb-state",
    ])
      expect(code).toContain(needle);
  });

  // `effect/ui` with Schema, the kit and hydration is about 487 KB raw and 165 KB gzip before a line
  // of Pressbed code. The draft page adds the kit Select, Drawer and Tabs (about 60 KB raw). The
  // bound is the measured size (911 KB raw, 300 KB gzip with the viewer, cards and upload dialog) plus
  // headroom. It stops silent growth.
  it("stays inside the size budget", () => {
    const bytes = dashboardBundle();
    expect(bytes.byteLength).toBeLessThanOrEqual(960 * 1000);
    expect(gzipSync(bytes).byteLength).toBeLessThanOrEqual(320 * 1000);
  });
});
