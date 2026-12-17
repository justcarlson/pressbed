// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { sheetEntryHtml } from "../src/sheet/page.ts";
import type { SheetFact } from "../src/sheet/session.ts";
import { AttachSheet, SheetEditor } from "../src/sheet/ui.ts";

const NONE = { seq: 0, kind: "resolve", name: "mine" } as const;

const fact = (over: Partial<SheetFact> = {}): SheetFact => ({
  kind: "status",
  phase: "saved",
  text: "Saved",
  canEdit: true,
  canUndo: false,
  canRedo: false,
  title: "Budget",
  ...over,
});

const button = (name: string, hidden = false) => HtmlLocator.role("button", { name, hidden });

describe("SheetEditor", () => {
  it.effect("hands the grid to the session and starts with an order that runs nothing", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SheetEditor, {});
      s.expectMount(AttachSheet({ order: NONE }));
    }),
  );

  it.effect("keeps every editing tool off the page, and the title locked, for a reader", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SheetEditor, {});
      s.mounted(AttachSheet, fact({ phase: "readonly", text: "View only", canEdit: false }));
      for (const name of [
        "Undo",
        "Redo",
        "Add row",
        "Delete row",
        "Add column",
        "Delete column",
        "Import CSV",
        "Save checkpoint",
      ]) {
        s.expect(button(name)).toBeAbsent();
        s.expect(button(name, true)).toBeDisabled();
      }
      s.expect(HtmlLocator.role("textbox", { name: "Sheet title" })).toBeDisabled();
    }),
  );

  it.effect("lets anyone export once the sheet has loaded, and not before", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SheetEditor, {});
      s.expect(button("Export CSV")).toBeDisabled();
      s.mounted(AttachSheet, fact({ phase: "readonly", canEdit: false }));
      s.expect(button("Export CSV")).toBeDisabled(false);
      s.click(button("Export CSV"));
      s.expectMount(AttachSheet({ order: { seq: 1, kind: "command", name: "export" } }));
    }),
  );

  it.effect("turns each press into the next order, and enables undo only when there is one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SheetEditor, {});
      s.mounted(AttachSheet, fact());
      s.expect(button("Undo")).toBeDisabled();
      s.mounted(AttachSheet, fact({ canUndo: true }));
      s.expect(button("Undo")).toBeDisabled(false);
      s.click(button("Add row"));
      s.expectMount(AttachSheet({ order: { seq: 1, kind: "command", name: "row+" } }));
      s.click(button("Undo"));
      s.expectMount(AttachSheet({ order: { seq: 2, kind: "command", name: "undo" } }));
    }),
  );

  it.effect("shows the two ways out of a conflict to a writer, and only while there is one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SheetEditor, {});
      s.expect(button("Keep mine")).toBeAbsent();
      s.mounted(AttachSheet, fact({ phase: "conflict", text: "Changed elsewhere" }));
      s.click(button("Use theirs"));
      s.expectMount(AttachSheet({ order: { seq: 1, kind: "resolve", name: "theirs" } }));
      s.mounted(AttachSheet, fact({ phase: "saved" }));
      s.expect(button("Keep mine")).toBeAbsent();
    }),
  );

  it.effect("never offers the conflict choice to a reader", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SheetEditor, {});
      s.mounted(AttachSheet, fact({ phase: "conflict", canEdit: false }));
      s.expect(button("Keep mine")).toBeAbsent();
      s.expect(button("Use theirs")).toBeAbsent();
    }),
  );
});

describe("sheetEntryHtml", () => {
  it("loads the hashed bundle and the kit styles, and holds no script of its own", () => {
    const html = sheetEntryHtml("types/sheet.0123abcd.js");
    assert.include(html, '<link rel="stylesheet" href="/_/kit.css">');
    assert.include(html, '<script src="/_/types/sheet.0123abcd.js"></script>');
    assert.notInclude(html, "<base");
    assert.notInclude(html, "https://");
    assert.notInclude(html, "http://");
    const scripts = Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gu));
    const inline = scripts.filter(
      ([, attrs]) => !(attrs ?? "").includes("src=") && !(attrs ?? "").includes("text/csv"),
    );
    assert.lengthOf(inline, 0);
  });

  it("escapes a hostile title and a hostile data block so neither can end its element", () => {
    const html = sheetEntryHtml(
      'x.js"><script>alert(1)</script>',
      "</title><script>x()</script>",
      "a</script><script>y()</script>,b",
    );
    assert.notInclude(html, "<script>alert(1)");
    assert.notInclude(html, "<script>x()");
    const doc = new DOMParser().parseFromString(html.replace(/<link\b[^>]*>/u, ""), "text/html");
    assert.lengthOf(doc.querySelectorAll("script"), 3);
    assert.strictEqual(doc.title, "</title><script>x()</script>");
  });
});
