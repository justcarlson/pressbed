/**
 * Design convergence tests (Slice 4D / Wave 5):
 * - Markdown and brief frontmatter (`pack`, `archetype`, `mode`) + explicit option precedence
 * - `@pressbed/ui` pack and layout chunk composition on rendered Markdown
 * - Preserved explicit `warm-editorial` and `brief` source semantics
 * - Editor `KIT_CSS` neutral & `--viz-1..8` token alignment with zero Node FS imports
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { verifyHtml } from "@pressbed/ui/verify";
import { buildReferenceCubeHtml } from "@pressbed/ui/viz/reference-cube";
import { extractDesignFrontMatter } from "../src/brief.ts";
import { render } from "../src/render.ts";

describe("Markdown & Brief design convergence", () => {
  it.effect("reads pack, archetype and mode frontmatter on Markdown and strips it from body", () =>
    Effect.gen(function* () {
      const md = [
        "---",
        "pack: studio",
        "archetype: comparison",
        "mode: dark",
        "---",
        "# Studio comparison",
        "",
        "Limestone ground with pure-space matrix.",
      ].join("\n");
      const { doc, frozen } = yield* render(md, { filename: "compare.md" });
      assert.strictEqual(frozen["pack"], "studio");
      assert.strictEqual(frozen["archetype"], "comparison");
      assert.strictEqual(frozen["mode"], "dark");
      assert.strictEqual(frozen["id"], "studio");
      assert.include(doc, "@layer tp.pack{");
      assert.include(doc, "@layer tp.layouts{");
      assert.include(doc, '<h1 id="studio-comparison">Studio comparison</h1>');
      assert.notInclude(doc, "pack: studio");
      assert.include(doc, 'content="#1f2428"');
    }),
  );

  it.effect(
    "lets explicit render options override frontmatter and rejects unknown packs/archetypes",
    () =>
      Effect.gen(function* () {
        const md = "---\npack: studio\narchetype: article\nmode: light\n---\n# Override test\n";
        const { doc, frozen } = yield* render(md, {
          pack: "grid",
          archetype: "decision",
          mode: "dark",
        });
        assert.strictEqual(frozen["pack"], "grid");
        assert.strictEqual(frozen["archetype"], "decision");
        assert.strictEqual(frozen["mode"], "dark");
        assert.include(doc, 'content="#0a0a0a"');
        assert.include(doc, "--decision-gap:");

        const badPack = yield* render("# Hello", { pack: "neon" }).pipe(Effect.flip);
        assert.include(badPack.message, "Unknown pack: neon");
        const badArchetype = yield* render("# Hello", { archetype: "dashboard" }).pipe(Effect.flip);
        assert.include(badArchetype.message, "Unknown archetype: dashboard");
      }),
  );

  it.effect("leaves plain Markdown horizontal rules untouched when not design frontmatter", () =>
    Effect.sync(() => {
      const md = "---\n\n# Heading after rule\n\n---\n";
      const extracted = extractDesignFrontMatter(md);
      assert.strictEqual(extracted.fields.size, 0);
      assert.strictEqual(extracted.body, md);
    }),
  );

  it.effect(
    "supports pack/archetype/mode frontmatter in brief layout while preserving brief semantics",
    () =>
      Effect.gen(function* () {
        const briefMd = [
          "---",
          "kicker: Architecture talk",
          "kind: talk",
          "source: https://example.com/talk",
          "length: 12:00",
          "pack: index",
          "mode: auto",
          "---",
          "# Brief convergence",
          "",
          "## Opening {at=0:30}",
          "",
          "First point.",
          "",
          "## Closing {at=6:00}",
          "",
          "Second point.",
        ].join("\n");
        const { doc, frozen } = yield* render(briefMd, { layout: "brief" });
        assert.strictEqual(frozen["pack"], "index");
        assert.strictEqual(frozen["layout"], "brief");
        assert.include(doc, 'class="brief"');
        assert.include(doc, 'class="ros"');
        assert.include(doc, 'href="https://example.com/talk"');
        assert.include(doc, "@layer tp.pack{");
      }),
  );

  it.effect(
    "routes auto theme via v2 selection intents with matching archetype CSS and preserves legacy warm-editorial",
    () =>
      Effect.gen(function* () {
        const plan = yield* render("# Plan doc", { theme: "auto", documentType: "plan" });
        assert.strictEqual(plan.frozen["id"], "grid");
        assert.strictEqual(plan.frozen["pack"], "grid");
        assert.strictEqual(plan.frozen["archetype"], "decision");
        assert.include(plan.doc, "--decision-gap:");

        const report = yield* render("# Report doc", { theme: "auto", documentType: "report" });
        assert.strictEqual(report.frozen["id"], "index");
        assert.strictEqual(report.frozen["pack"], "index");
        assert.strictEqual(report.frozen["archetype"], "report");
        assert.include(report.doc, "--report-gap:");

        const reportOnly = yield* render("# Report archetype only", { archetype: "report" });
        assert.strictEqual(reportOnly.frozen["pack"], "index");
        assert.strictEqual(reportOnly.frozen["archetype"], "report");

        const legacyPack = yield* render("# Explicit legacy pack", { pack: "warm-editorial" });
        assert.strictEqual(legacyPack.frozen["id"], "warm-editorial");
        assert.strictEqual(legacyPack.frozen["pack"], "warm-editorial");
        assert.include(legacyPack.doc, "#faf6ee");

        const legacy = yield* render("# Legacy doc", { theme: "warm-editorial", mode: "auto" });
        assert.strictEqual(legacy.frozen["id"], "warm-editorial");
        assert.include(legacy.doc, "#faf6ee");
      }),
  );

  it.effect("verifies the Index / Report Reference Cube under interactive=viz profile", () =>
    Effect.sync(() => {
      assert.isTrue(verifyHtml(buildReferenceCubeHtml()).ok);
    }),
  );
});
