// @vitest-environment happy-dom
/** The artifact gallery: its pure model, its server render and what a person does on the page. */
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HtmlServer } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Gallery } from "../src/artifacts/gallery/component.ts";
import { GalleryWrite } from "../src/artifacts/gallery/host.ts";
import {
  ARCHIVE_FOLDER,
  attentionItems,
  breadcrumbOf,
  filtered,
  folderCounts,
  type GalleryProps,
  initialModel,
  type Item,
  PAGE_SIZE,
  pageOfItems,
  RECENT_LIMIT,
  typeCounts,
} from "../src/artifacts/gallery/model.ts";
import { Browser } from "../src/ui/browser.ts";
import { makeCalls, recordingBrowser } from "./ui/support.ts";

const item = (id: string, patch: Partial<Item> = {}): Item => ({
  id,
  ref: id,
  title: `Artifact ${id}`,
  type: "doc",
  folder: null,
  updatedAt: `2026-12-0${(id.charCodeAt(0) % 9) + 1}T08:00:00Z`,
  role: "owner",
  attention: "",
  ...patch,
});

const props = (items: ReadonlyArray<Item>, patch: Partial<GalleryProps> = {}): GalleryProps => ({
  baseUrl: "",
  csrf: "csrf-token",
  theme: "system",
  owner: "Ana",
  login: "ana@example.test",
  writable: true,
  items,
  ...patch,
});

const LIBRARY: ReadonlyArray<Item> = [
  item("alpha", { type: "doc", folder: "Plans" }),
  item("beta", { type: "sheet", folder: "Plans", attention: "requested" }),
  item("gamma", { type: "design" }),
  item("delta", { type: "slides" }),
  item("epsilon", { type: "whiteboard" }),
  item("zeta", { type: "page", folder: ARCHIVE_FOLDER }),
];

interface Writes {
  readonly calls: Array<{ readonly method: string; readonly path: string; readonly body: unknown }>;
}

const recordingWrite = (writes: Writes, data: unknown = { artifact: { id: "made", slug: null } }) =>
  Layer.succeed(
    GalleryWrite,
    GalleryWrite.of({
      write: (method, path, _csrf, body) =>
        Effect.sync(() => {
          writes.calls.push({ method, path, body });
          return { ok: true, status: 200, data };
        }),
    }),
  );

const mount = (input: GalleryProps, writes: Writes = { calls: [] }) =>
  HtmlPlay.make(Gallery, input).pipe(
    Effect.provide(Layer.mergeAll(recordingBrowser(makeCalls()), recordingWrite(writes))),
  );

describe("gallery model", () => {
  it("keeps the archive out of the library and lists it on its own", () => {
    const model = initialModel(props(LIBRARY));
    assert.strictEqual(filtered(model).length, 5);
    assert.isFalse(filtered(model).some((entry) => entry.id === "zeta"));
    assert.deepStrictEqual(
      filtered({ ...model, scope: "archive" }).map((entry) => entry.id),
      ["zeta"],
    );
  });

  it("narrows by type, folder and search", () => {
    const model = initialModel(props(LIBRARY));
    assert.deepStrictEqual(
      filtered({ ...model, scope: "all", type: "sheet" }).map((entry) => entry.id),
      ["beta"],
    );
    assert.deepStrictEqual(
      filtered({ ...model, scope: "folder", folder: "Plans" })
        .map((entry) => entry.id)
        .sort(),
      ["alpha", "beta"],
    );
    assert.deepStrictEqual(
      filtered({ ...model, scope: "all", query: "GAMMA" }).map((entry) => entry.id),
      ["gamma"],
    );
  });

  it("counts types and folders", () => {
    assert.strictEqual(typeCounts(LIBRARY).find((entry) => entry.name === "doc")?.count, 1);
    assert.deepStrictEqual(folderCounts(LIBRARY), [{ name: "Plans", count: 2 }]);
  });

  it("pages in steps of PAGE_SIZE", () => {
    const many = Array.from({ length: PAGE_SIZE + 5 }, (_, index) => item(`id${index}`));
    const model = { ...initialModel(props(many)), scope: "all" as const };
    assert.strictEqual(pageOfItems(model).length, PAGE_SIZE);
    assert.strictEqual(pageOfItems({ ...model, shown: PAGE_SIZE * 2 }).length, PAGE_SIZE + 5);
  });

  it("names the place in the breadcrumb", () => {
    const model = initialModel(props(LIBRARY));
    assert.deepStrictEqual(breadcrumbOf(model), ["Library", "Recent"]);
    assert.deepStrictEqual(breadcrumbOf({ ...model, scope: "folder", folder: "Plans" }), [
      "Library",
      "Folders",
      "Plans",
    ]);
  });

  it("lists the artifacts that wait on the agent, failed ones first", () => {
    const waiting = [
      item("a", { attention: "requested", updatedAt: "2026-12-09T08:00:00Z" }),
      item("b", { attention: "failed", updatedAt: "2026-12-01T08:00:00Z" }),
      item("c"),
      item("d", { attention: "requested", folder: ARCHIVE_FOLDER }),
      item("e", { attention: "requested", updatedAt: "2026-12-05T08:00:00Z" }),
    ];
    assert.deepStrictEqual(
      attentionItems(initialModel(props(waiting))).map((entry) => entry.id),
      ["b", "a", "e"],
    );
  });

  it("caps Recent at the newest items, but a search or type tab reads the whole library", () => {
    const many = Array.from({ length: RECENT_LIMIT + 3 }, (_, index) =>
      item(`n${String(index).padStart(2, "0")}`, {
        type: index === 0 ? "sheet" : "doc",
        title: index === 0 ? "Oldest budget" : `Newer ${index}`,
        updatedAt: `2026-12-${String(index + 1).padStart(2, "0")}T08:00:00Z`,
      }),
    );
    const model = { ...initialModel(props(many)), scope: "recent" as const };
    assert.strictEqual(filtered(model).length, RECENT_LIMIT);
    assert.deepStrictEqual(
      filtered({ ...model, query: "budget" }).map((entry) => entry.title),
      ["Oldest budget"],
    );
    assert.strictEqual(filtered({ ...model, type: "doc" }).length, RECENT_LIMIT + 2);
  });
});

describe("gallery server render", () => {
  it.effect("draws the toolbar, the sidebar and the cards without a script", () =>
    Effect.gen(function* () {
      const rendered = yield* HtmlServer.renderToHtml(Gallery, props(LIBRARY), {
        includeProps: true,
      }).pipe(Effect.provide(Layer.mergeAll(Browser.layerServer, GalleryWrite.layerServer)));
      assert.lengthOf(rendered.failures, 0);
      assert.include(rendered.html, "Search artifacts");
      assert.include(rendered.html, "Needs attention");
      assert.include(rendered.html, "Artifact alpha");
      assert.include(rendered.html, "pb-g-side");
      assert.notInclude(rendered.html, "<footer");
      assert.notInclude(rendered.html, "<pattern");
      assert.notInclude(rendered.html, "color-mix");
    }),
  );

  it.effect("hides New and the card actions from a read-only reader", () =>
    Effect.gen(function* () {
      const rendered = yield* HtmlServer.renderToHtml(
        Gallery,
        props(LIBRARY, { writable: false, csrf: "" }),
        { includeProps: true },
      ).pipe(Effect.provide(Layer.mergeAll(Browser.layerServer, GalleryWrite.layerServer)));
      assert.lengthOf(rendered.failures, 0);
      assert.notInclude(rendered.html, 'aria-label="New artifact"');
      assert.notInclude(rendered.html, "More actions");
    }),
  );

  it.effect("shows no attention row when nothing waits on the agent", () =>
    Effect.gen(function* () {
      const rendered = yield* HtmlServer.renderToHtml(
        Gallery,
        props([item("a"), item("b", { type: "sheet" })]),
        { includeProps: true },
      ).pipe(Effect.provide(Layer.mergeAll(Browser.layerServer, GalleryWrite.layerServer)));
      assert.notInclude(rendered.html, "Needs attention");
    }),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("gallery interactions", (it) => {
  it.effect("a type tab narrows the cards", () =>
    Effect.gen(function* () {
      const play = yield* mount(props(LIBRARY));
      yield* play.expect(Locator.text("Artifact gamma")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^sheet\b/iu }));
      yield* play.expect(Locator.text("Artifact beta")).toExist();
      yield* play.expect(Locator.text("Artifact gamma")).toBeAbsent();
    }),
  );

  it.effect("a sidebar type row leaves the archive and matches the live count", () =>
    Effect.gen(function* () {
      const play = yield* mount(props(LIBRARY));
      yield* play.click(HtmlLocator.role("button", { name: /^Archive\s*\d+$/u }));
      yield* play.expect(Locator.text("Artifact zeta")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^slides\s*\d+$/u }));
      yield* play.expect(Locator.text("Artifact delta")).toExist();
      yield* play.expect(Locator.text("Artifact zeta")).toBeAbsent();
    }),
  );

  it.effect("a sidebar type row finds an artifact older than the newest twelve", () =>
    Effect.gen(function* () {
      const many = Array.from({ length: RECENT_LIMIT + 2 }, (_, index) =>
        item(`m${String(index).padStart(2, "0")}`, {
          type: index === 0 ? "sheet" : "doc",
          updatedAt: `2026-12-${String(index + 1).padStart(2, "0")}T08:00:00Z`,
        }),
      );
      const play = yield* mount(props(many));
      yield* play.expect(Locator.text("Artifact m00")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: /^sheet\s*\d+$/u }));
      yield* play.expect(Locator.text("Artifact m00")).toExist();
    }),
  );

  it.effect("the list toggle keeps every card", () =>
    Effect.gen(function* () {
      const play = yield* mount(props(LIBRARY));
      yield* play.click(HtmlLocator.role("button", { name: "List view" }));
      yield* play.expect(Locator.text("Artifact alpha")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Grid view" }));
      yield* play.expect(Locator.text("Artifact alpha")).toExist();
    }),
  );

  it.effect("typing in the search narrows the cards", () =>
    Effect.gen(function* () {
      const play = yield* mount(props(LIBRARY));
      yield* play.type(HtmlLocator.role("searchbox"), "delta");
      yield* play.expect(Locator.text("Artifact delta")).toExist();
      yield* play.expect(Locator.text("Artifact alpha")).toBeAbsent();
    }),
  );

  it.effect("New posts the chosen type to /api/a", () =>
    Effect.gen(function* () {
      const writes: Writes = { calls: [] };
      const play = yield* mount(props(LIBRARY), writes);
      yield* play.click(HtmlLocator.role("button", { name: "New artifact" }));
      yield* play.expect(HtmlLocator.role("dialog")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Create" }));
      yield* TestHost.settle;
      assert.strictEqual(writes.calls[0]?.method, "POST");
      assert.strictEqual(writes.calls[0]?.path, "/api/a");
    }),
  );

  it.effect("a read-only reader gets no New button", () =>
    Effect.gen(function* () {
      const play = yield* mount(props(LIBRARY, { writable: false, csrf: "" }));
      yield* play.expect(HtmlLocator.role("button", { name: "New artifact" })).toBeAbsent();
    }),
  );
});
