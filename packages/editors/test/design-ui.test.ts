// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { designEntryHtml } from "../src/design/page.ts";
import { AttachDesign, DesignEditor } from "../src/design/ui.ts";

const NONE = { seq: 0, kind: "command", name: "" } as const;
const status = (canEdit: boolean, phase: "idle" | "conflict", mineFailed = false) =>
  ({ kind: "status", text: canEdit ? "Saved" : "View only", phase, canEdit, mineFailed }) as const;

describe("DesignEditor", () => {
  it.effect("hands the canvas to the session and starts with no order", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DesignEditor, {});
      s.expectMount(AttachDesign({ order: NONE }));
    }),
  );

  it.effect("shows the edit tools to a writer and never to a viewer (E39)", () =>
    Effect.gen(function* () {
      const reader = yield* HtmlScene.make(DesignEditor, {});
      reader.mounted(AttachDesign, status(false, "idle"));
      for (const name of ["Add artboard", "Add note", "Undo", "Redo"]) {
        reader.expect(HtmlLocator.role("button", { name })).toBeAbsent();
      }
      reader.expect(HtmlLocator.role("button", { name: "Play" })).toBeDisabled(false);

      const writer = yield* HtmlScene.make(DesignEditor, {});
      writer.mounted(AttachDesign, status(true, "idle"));
      writer.click(HtmlLocator.role("button", { name: "Add artboard" }));
      writer.expectMount(AttachDesign({ order: { seq: 1, kind: "command", name: "add-board" } }));
      writer.click(HtmlLocator.role("button", { name: "Fit" }));
      writer.expectMount(AttachDesign({ order: { seq: 2, kind: "command", name: "fit" } }));
    }),
  );

  it.effect("shows the two ways out of a conflict only while there is one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DesignEditor, {});
      s.expect(HtmlLocator.role("button", { name: "Keep mine" })).toBeAbsent();
      s.mounted(AttachDesign, status(true, "conflict", true));
      s.click(HtmlLocator.role("button", { name: "Use theirs" }));
      s.expectMount(AttachDesign({ order: { seq: 1, kind: "resolve", name: "theirs" } }));
    }),
  );

  // The page is a grid whose rows are the bar and the canvas, and its wrappers vanish
  // (`display: contents`): anything beside the bar would become a grid item of its own.
  it.effect("keeps the conflict controls inside the bar (R1-1)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DesignEditor, {});
      s.mounted(AttachDesign, status(true, "conflict", true));
      const bar = HtmlLocator.role("toolbar", { name: "Canvas" });
      for (const name of ["Keep mine", "Use theirs"]) {
        s.expect(Locator.inside(bar, HtmlLocator.role("button", { name }))).toBeDisabled(false);
      }
      s.expect(Locator.inside(bar, HtmlLocator.role("alert"))).toBeDisabled(false);
    }),
  );
});

describe("designEntryHtml", () => {
  it("escapes the title and the bundle path, and has no inline script", () => {
    const html = designEntryHtml('types/design.0123abcd.js"><script>x</script>', "<b>T</b>");
    assert.notInclude(html, "<script>x");
    assert.notInclude(html, "<b>T</b>");
    assert.include(html, '<script src="/_/shot.js"></script>');
    assert.strictEqual([...html.matchAll(/<script\b/giu)].length, 2);
  });
});
