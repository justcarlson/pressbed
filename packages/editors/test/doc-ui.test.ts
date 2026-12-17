// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { AttachDoc, DocEditor } from "../src/doc/ui.ts";
import { docEntryHtml } from "../src/doc/page.ts";

const NONE = { seq: 0, kind: "command", name: "" } as const;

describe("DocEditor", () => {
  it.effect("hands the writing surface to the session and starts with no order", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DocEditor, {});
      s.expectMount(AttachDoc({ order: NONE }));
    }),
  );

  it.effect(
    "disables the tools for a reader and enables them once the session says they can edit",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(DocEditor, {});
        const bold = HtmlLocator.role("button", { name: "Bold", hidden: true });
        s.expect(bold).toBeDisabled();
        s.mounted(AttachDoc, { kind: "status", text: "Saved", phase: "idle", canEdit: true });
        s.expect(HtmlLocator.role("button", { name: "Bold" })).toBeDisabled(false);
      }),
  );

  it.effect("shows the cell and picture tools to a writer and never to a reader", () =>
    Effect.gen(function* () {
      const reflect = {
        kind: "reflect",
        state: { on: [], block: "p", inCell: true, media: true },
      } as const;
      const reader = yield* HtmlScene.make(DocEditor, {});
      reader.mounted(AttachDoc, {
        kind: "status",
        text: "View only",
        phase: "idle",
        canEdit: false,
      });
      reader.mounted(AttachDoc, reflect);
      reader.expect(HtmlLocator.role("button", { name: "Remove" })).toBeAbsent();
      reader.expect(HtmlLocator.role("button", { name: "Add row" })).toBeAbsent();

      const writer = yield* HtmlScene.make(DocEditor, {});
      writer.mounted(AttachDoc, { kind: "status", text: "Saved", phase: "idle", canEdit: true });
      writer.mounted(AttachDoc, reflect);
      writer.click(HtmlLocator.role("button", { name: "Remove" }));
      writer.expectMount(AttachDoc({ order: { seq: 1, kind: "restyle", name: "delete" } }));
    }),
  );

  it.effect("turns a press into the next order for the session", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DocEditor, {});
      s.mounted(AttachDoc, { kind: "status", text: "Saved", phase: "idle", canEdit: true });
      s.click(HtmlLocator.role("button", { name: "Bold" }));
      s.expectMount(AttachDoc({ order: { seq: 1, kind: "command", name: "bold" } }));
      s.click(HtmlLocator.role("button", { name: "Italic" }));
      s.expectMount(AttachDoc({ order: { seq: 2, kind: "command", name: "italic" } }));
    }),
  );

  it.effect("shows the two ways out of a conflict only while there is one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DocEditor, {});
      s.expect(HtmlLocator.role("button", { name: "Keep mine" })).toBeAbsent();
      s.mounted(AttachDoc, {
        kind: "status",
        text: "Changed elsewhere",
        phase: "conflict",
        canEdit: true,
      });
      s.click(HtmlLocator.role("button", { name: "Use theirs" }));
      s.expectMount(AttachDoc({ order: { seq: 1, kind: "resolve", name: "theirs" } }));
    }),
  );
});

describe("docEntryHtml", () => {
  it("escapes the title and the bundle path, and has no inline script", () => {
    const html = docEntryHtml('types/doc.0123abcd.js"><script>x</script>', "<b>T</b>");
    assert.notInclude(html, "<script>x");
    assert.notInclude(html, "<b>T</b>");
    assert.include(html, '<script src="/_/shot.js"></script>');
    assert.strictEqual([...html.matchAll(/<script\b/giu)].length, 2);
  });
});
