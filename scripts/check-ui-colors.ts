import { Schema } from "effect";
import { globSync, readFileSync, writeFileSync } from "node:fs";

const SOURCES = [
  "packages/*/src/**/*.{ts,tsx,js,mjs,css,html,svg,json}",
  "packages/ui/assets/**/*.{js,mjs,css,html,svg,json}",
  "tailplan_themes/**/*.{css,json}",
  "tailplan_web/**/*.{js,css,html,svg}",
];
const TOKEN_FILES = [
  "packages/server/src/design-system/tokens.ts",
  "packages/server/src/ui/palettes.ts",
  "packages/ui/assets/palettes/*.json",
  "packages/ui/assets/color/primitives.json",
  "tailplan_themes/palettes/*.json",
];
const BASELINE = "scripts/ui-colors.baseline.json";
const COLOR =
  /(?<![\w&./#]|url\(|href=["'])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\brgba?\(\s*\.?\d[^)]*\)/giu;

const Counts = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite));
export type Counts = typeof Counts.Type;
const decodeCounts = Schema.decodeSync(Schema.fromJsonString(Counts));

export function colorsIn(source: string): string[] {
  const code = source.replace(/^\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)/gmu, "");
  return Array.from(code.matchAll(COLOR), ([color]) =>
    color
      .toLowerCase()
      .replace(/\s*([(),/])\s*/gu, "$1")
      .replace(/\s+/gu, " "),
  );
}

export function excess(counts: Counts, allowed: Counts): string[] {
  return Object.entries(counts).flatMap(([file, colors]) =>
    Object.entries(colors).flatMap(([color, count]) => {
      const extra = count - (allowed[file]?.[color] ?? 0);
      return extra > 0 ? [`${file}: ${color} (${extra})`] : [];
    }),
  );
}

function scan(): Counts {
  const files = globSync(SOURCES, { exclude: ["**/node_modules/**", ...TOKEN_FILES] });
  return Object.fromEntries(
    [...new Set(files)].sort().flatMap((file) => {
      const colors = colorsIn(readFileSync(file, "utf8")).sort();
      const counts = new Map<string, number>();
      for (const color of colors) counts.set(color, (counts.get(color) ?? 0) + 1);
      return colors.length ? [[file, Object.fromEntries(counts)]] : [];
    }),
  );
}

function main(write: boolean) {
  const baseline = decodeCounts(readFileSync(BASELINE, "utf8"));
  const current = scan();
  const added = excess(current, baseline);
  if (added.length) {
    console.error(
      "New raw colors. Use a theme token (packages/server/src/design-system/tokens.ts):\n" +
        added.join("\n"),
    );
    return 1;
  }
  const removed = excess(baseline, current);
  if (removed.length === 0) return 0;
  if (write) {
    writeFileSync(BASELINE, JSON.stringify(current, null, 2) + "\n");
    return 0;
  }
  console.error(
    `${BASELINE} allows colors that are gone. Run node scripts/check-ui-colors.ts --write:\n` +
      removed.join("\n"),
  );
  return 1;
}

if (import.meta.main) process.exitCode = main(process.argv.includes("--write"));
