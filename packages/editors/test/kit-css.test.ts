import { describe, expect, it } from "@effect/vitest";
import { KIT_CSS } from "../src/kit-css.ts";

/** The body of the first rule whose selector list contains `selector` exactly. */
const ruleFor = (selector: string): string => {
  const index = KIT_CSS.split("\n").findIndex((line) => line.startsWith(`${selector} {`));
  return index < 0 ? "" : (KIT_CSS.split("\n")[index] ?? "");
};

describe("kit.css", () => {
  it("carries Pigment tokens with light, dark media and theme overrides", () => {
    expect(KIT_CSS).toContain("--background: #fafafa");
    expect(KIT_CSS).toContain("--background: #09090b");
    expect(KIT_CSS).toContain("@media (prefers-color-scheme: dark)");
    expect(KIT_CSS).toContain(':root:not([data-theme="light"])');
    expect(KIT_CSS).toContain(':root[data-theme="dark"]');
    expect(KIT_CSS).toContain(':root[data-theme="light"]');
  });

  it("styles every editor surface", () => {
    for (const selector of [
      "#doc",
      "#bar",
      "#menu",
      "dialog#embed-dialog",
      "table.sheet",
      "#view",
      ".sticky",
      "#player",
      "#world svg line",
    ]) {
      expect(KIT_CSS.includes(selector)).toBe(true);
    }
  });

  it("draws the empty-line hint as an inline placeholder, not a floating box", () => {
    const rule = /\n#hint \{([^}]*)\}/u.exec(KIT_CSS)?.[1] ?? "";
    expect(rule).toContain("position: absolute");
    expect(rule).toContain("pointer-events: none");
    expect(rule).toContain("color: var(--muted-foreground)");
    expect(rule).toContain("opacity: 0.6");
    for (const banned of [
      "position: fixed",
      "right:",
      "bottom:",
      "background",
      "box-shadow",
      "padding",
    ]) {
      expect(rule).not.toContain(banned);
    }
    expect(KIT_CSS).toContain("#hint[hidden] { display: none; }");
  });

  it("has the checklist rules for the editor and the static export", () => {
    expect(KIT_CSS).toContain('#doc li[data-todo="done"]::after');
    expect(KIT_CSS).toContain('.doc-static li[data-todo="done"]::before');
    expect(KIT_CSS).toContain("li[data-todo]");
  });

  it("has the figure align and size rules for the editor and the static export", () => {
    for (const rule of [
      "figure.align-left",
      "figure.align-right",
      "figure.align-center",
      "figure.size-small",
      "figure.size-medium",
    ]) {
      expect(KIT_CSS).toContain(`#doc ${rule}`);
      expect(KIT_CSS).toContain(`.doc-static ${rule}`);
    }
  });

  it("never hard-codes a light-only checkmark stroke", () => {
    expect(KIT_CSS).not.toContain("%23101010");
    expect(KIT_CSS).not.toContain("#101010");
    expect(KIT_CSS).toContain("mask:");
  });

  it("holds 44px touch targets on coarse pointers", () => {
    const start = KIT_CSS.indexOf("@media (pointer: coarse)");
    expect(start).toBeGreaterThan(-1);
    const block = KIT_CSS.slice(start, start + 600);
    expect(block).toContain("min-height: 44px");
    expect(block).toContain("min-width: 44px");
  });

  it("styles the table, so Tab-added rows look like the rest", () => {
    expect(ruleFor("#doc table")).toContain("border-collapse: collapse");
    expect(KIT_CSS).toContain("#doc th, #doc td");
  });

  it("has balanced braces and no template leftovers", () => {
    expect(KIT_CSS.split("{").length).toBe(KIT_CSS.split("}").length);
    expect(KIT_CSS).not.toContain("${");
    expect(KIT_CSS).not.toContain("undefined");
  });

  it("has no inline script hooks or remote urls", () => {
    expect(KIT_CSS).not.toMatch(/url\(["']?https?:/u);
    expect(KIT_CSS).not.toContain("@import");
  });

  it("exposes Pigment-aligned --chart-1..8 and --viz-1..8 tokens without Node imports", () => {
    for (let i = 1; i <= 8; i += 1) {
      expect(KIT_CSS).toContain(`--chart-${i}:`);
      expect(KIT_CSS).toContain(`--viz-${i}: var(--chart-${i});`);
    }
  });
});
