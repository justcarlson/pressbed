/**
 * `ManagementApp`: the one component behind the dashboard, the keys page, the activate page and the
 * command palette. The server renders it from `AppProps`; the browser hydrates the same props.
 * Everything outside the view goes through the `Browser` service, so tests swap in a fake.
 */
import { Effect, Layer, Schema } from "effect";
import { Command, Component } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { Toaster } from "effect/ui/kit";
import { PbToastHost } from "../design-system/index.ts";
import { Browser } from "./browser.ts";
import { Model, Msg, UndoAction } from "./messages.ts";
import {
  AppProps,
  type Chrome,
  type DashboardData,
  dashPath,
  defaultDirection,
  type Draft,
  draftPath,
  normalizeDashboard,
  openHref,
  Page,
  queryOf,
  type Theme,
} from "./model.ts";
import {
  findDraft,
  type PaletteItem,
  paletteItems,
  removeLocal,
  rowOrder,
  toggleStarLocal,
  withQuery,
} from "./state.ts";
import { activatePage, dashboardPage, keysPage, palette, shell } from "./views.ts";

// ---------------------------------------------------------------------------------------------
// Commands. Each one returns the app's own message, `Msg.Ignored` when nothing needs to follow.
// ---------------------------------------------------------------------------------------------

export class LoadDashboard extends Command.Service<LoadDashboard>()("pressbed/ui/LoadDashboard", {
  args: { json: Schema.String, page: Schema.String },
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ json, page }): Effect.Effect<Msg> =>
        Effect.gen(function* () {
          const raw = yield* browser.getJson(json);
          if (raw === undefined) {
            return Msg.FailedRequest({ message: "Could not load drafts. Try again." });
          }
          yield* browser.replaceUrl(page);
          return Msg.LoadedDashboard({ data: normalizeDashboard(raw) });
        });
    }),
  );
}

export class Debounce extends Command.Service<Debounce>()("pressbed/ui/Debounce", {
  args: { seq: Schema.Number },
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ seq }): Effect.Effect<Msg> =>
      Effect.sleep("200 millis").pipe(Effect.as(Msg.SettledSearch({ seq }))),
    ),
  );
}

export class PostAction extends Command.Service<PostAction>()("pressbed/ui/PostAction", {
  args: { path: Schema.String, csrf: Schema.String, refresh: Schema.Boolean },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ path, csrf, refresh }): Effect.Effect<Msg> =>
        browser.post(path, csrf).pipe(Effect.map((ok) => Msg.FinishedPost({ ok, refresh })));
    }),
  );
}

export class PostBulk extends Command.Service<PostBulk>()("pressbed/ui/PostBulk", {
  args: { ids: Schema.Array(Schema.String), action: UndoAction, csrf: Schema.String },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ ids, action, csrf }): Effect.Effect<Msg> =>
        browser
          .post("/dashboard/bulk", csrf, { draftIds: ids, action })
          .pipe(Effect.map((ok) => Msg.FinishedPost({ ok, refresh: true })));
    }),
  );
}

export class SaveTheme extends Command.Service<SaveTheme>()("pressbed/ui/SaveTheme", {
  args: { theme: Schema.Literals(["system", "light", "dark"]), csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ theme, csrf }): Effect.Effect<Msg> =>
        Effect.gen(function* () {
          yield* browser.applyTheme(theme);
          if (csrf !== "") yield* browser.post("/dashboard/theme", csrf, { theme });
          return Msg.Ignored();
        });
    }),
  );
}

export class Go extends Command.Service<Go>()("pressbed/ui/Go", {
  args: { href: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ href }): Effect.Effect<Msg> =>
        browser.navigate(href).pipe(Effect.as(Msg.Ignored()));
    }),
  );
}

export class FocusElement extends Command.Service<FocusElement>()("pressbed/ui/FocusElement", {
  args: { selector: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ selector }): Effect.Effect<Msg> =>
        browser.focus(selector).pipe(Effect.as(Msg.Ignored()));
    }),
  );
}

export class RevealElement extends Command.Service<RevealElement>()("pressbed/ui/RevealElement", {
  args: { selector: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ selector }): Effect.Effect<Msg> =>
        browser.reveal(selector).pipe(Effect.as(Msg.Ignored()));
    }),
  );
}

export class CopyText extends Command.Service<CopyText>()("pressbed/ui/CopyText", {
  args: { text: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ text }): Effect.Effect<Msg> =>
        browser.copy(text).pipe(Effect.map((ok) => Msg.CopiedLink({ ok })));
    }),
  );
}

export class SignOut extends Command.Service<SignOut>()("pressbed/ui/SignOut", {
  args: { csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ csrf }): Effect.Effect<Msg> =>
        Effect.gen(function* () {
          yield* browser.post("/auth/sign-out", csrf);
          yield* browser.navigate("/auth/sign-in");
          return Msg.Ignored();
        });
    }),
  );
}

export class Notify extends Command.Service<Notify>()("pressbed/ui/Notify", {
  args: { id: Schema.String, title: Schema.String, type: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;
      return ({ id, title, type }): Effect.Effect<Msg> =>
        toaster.add({ id, title, type }).pipe(Effect.as(Msg.Ignored()));
    }),
  );
}

/** Every Command layer. They need `Browser` and `Toaster`. */
export const ManagementCommands = Layer.mergeAll(
  LoadDashboard.layer,
  Debounce.layer,
  PostAction.layer,
  PostBulk.layer,
  SaveTheme.layer,
  Go.layer,
  FocusElement.layer,
  RevealElement.layer,
  CopyText.layer,
  SignOut.layer,
  Notify.layer,
);

// ---------------------------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------------------------

export const emptyData: DashboardData = {
  view: "active",
  q: "",
  sort: "updated",
  direction: "desc",
  group: "time",
  tag: "",
  repo: "",
  counts: { active: 0, favorites: 0, living: 0, shared: 0, archived: 0 },
  tags: [],
  repos: [],
  favorites: [],
  drafts: [],
};

const initialModel = (props: AppProps): Model => {
  const data = Page.is("Dashboard")(props.page) ? props.page.data : emptyData;
  return {
    data,
    theme: props.chrome.theme,
    search: data.q,
    seq: 0,
    loading: false,
    notice: "",
    selected: [],
    cursor: "",
    favOpen: true,
    account: false,
    filter: false,
    display: false,
    rowMenu: "",
    palette: false,
    query: "",
    highlighted: "",
    undo: null,
  };
};

type U = Component.Update<Model, Msg, never, AppProps>;

const loadCommand = (data: DashboardData) =>
  LoadDashboard.make({
    json: dashPath(queryOf(data), "json"),
    page: dashPath(queryOf(data)),
  });

/** A new query: show the old rows dimmed while the new ones load. */
const requery = (
  $: U,
  change: Partial<
    Pick<DashboardData, "view" | "q" | "sort" | "direction" | "group" | "tag" | "repo">
  >,
  extra: Partial<Model> = {},
) => {
  const data = withQuery($.model.data, change);
  return $.evolve({
    ...extra,
    data,
    loading: true,
    selected: [],
    cursor: "",
    notice: "",
  }).run(loadCommand(data));
};

const reload = ($: U) => $.evolve({ loading: true }).run(loadCommand($.model.data));

const CLOSED = { palette: false, query: "", highlighted: "" } as const;

const undoToast = (ids: ReadonlyArray<string>, action: UndoAction) => ({
  id: `undo:${action}:${ids.join(",")}`,
  title: `${action === "archive" ? "Archived" : "Unarchived"} ${ids.length} ${
    ids.length === 1 ? "draft" : "drafts"
  }`,
  type: "undo",
});

const moveToArchive = (
  $: U,
  ids: ReadonlyArray<string>,
  action: UndoAction,
  extra: Partial<Model> = {},
) =>
  ids.length === 0
    ? $.model
    : $.evolve({
        ...extra,
        data: removeLocal($.model.data, ids),
        selected: [],
        undo: { ids: [...ids], action },
      }).run(
        Notify.make(undoToast(ids, action)),
        PostBulk.make({ ids, action, csrf: $.props.chrome.csrf }),
      );

const archiveOne = ($: U, draft: Draft) =>
  moveToArchive(
    $,
    [draft.draftId],
    draft.archived || $.model.data.view === "archived" ? "unarchive" : "archive",
  );

const absoluteLink = (chrome: Chrome, draft: Draft): string =>
  draft.shareUrl !== ""
    ? draft.shareUrl
    : `${chrome.baseUrl.replace(/\/$/, "")}${draftPath(draft.draftId)}`;

const starStep = ($: U, id: string) => {
  const draft = findDraft($.model.data, id);
  if (draft === undefined) return $.model;
  return $.evolve({ data: toggleStarLocal($.model.data, id) }).run(
    PostAction.make({
      path: `/dashboard/drafts/${encodeURIComponent(id)}/${draft.favorite ? "unfavorite" : "favorite"}`,
      csrf: $.props.chrome.csrf,
      refresh: false,
    }),
  );
};

const chooseItem = ($: U, item: PaletteItem) => {
  const closed = $.evolve({ ...CLOSED });
  if (item.kind === "link") return closed.run(Go.make({ href: item.target }));
  if (item.kind === "draft") {
    const draft = findDraft($.model.data, item.target);
    return closed.run(
      Go.make({ href: draft === undefined ? draftPath(item.target) : draftPath(draft.draftId) }),
    );
  }
  if (item.kind === "theme") {
    const theme = item.target as Theme;
    return closed.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.chrome.csrf }));
  }
  return closed.run(SignOut.make({ csrf: $.props.chrome.csrf }));
};

const cursorDraft = (model: Model): Draft | undefined =>
  model.cursor === "" ? undefined : findDraft(model.data, model.cursor);

const rowSelector = (id: string): string => `[data-draft-id="${id.replaceAll('"', '\\"')}"]`;

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

export const ManagementApp = Html.component({
  name: "ManagementApp",
  props: AppProps,
  model: Model,
  message: Msg,
})
  .make({
    init: ($) => $.set(initialModel($.props)),
    update: {
      Ignored: ($) => $.model,

      // Palette
      OpenedPalette: ($) =>
        $.evolve({
          palette: true,
          query: "",
          highlighted: "",
          account: false,
          filter: false,
          display: false,
          rowMenu: "",
        }),
      ClosedPalette: ($) => $.evolve({ ...CLOSED }),
      EditedPalette: ($, { value }) => $.evolve({ query: value }),
      HighlightedPalette: ($, { value }) => $.evolve({ highlighted: value ?? "" }),
      PickedPalette: ($, { label }) => {
        const items = paletteItems($.props.chrome, $.model.data, $.model.theme, $.model.query);
        const highlighted = items.find((item) => item.value === $.model.highlighted);
        const item =
          highlighted !== undefined && highlighted.label === label
            ? highlighted
            : items.find((entry) => entry.label === label);
        return item === undefined ? $.evolve({ ...CLOSED }) : chooseItem($, item);
      },

      // Overlays
      SetAccount: ($, { open }) => $.evolve({ account: open }),
      SetFilter: ($, { open }) => $.evolve({ filter: open }),
      SetDisplay: ($, { open }) => $.evolve({ display: open }),
      SetRowMenu: ($, { id, open }) =>
        $.evolve({ rowMenu: open ? id : $.model.rowMenu === id ? "" : $.model.rowMenu }),
      ChoseTheme: ($, { theme }) =>
        $.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.chrome.csrf })),

      // Query
      EditedSearch: ($, { value }) =>
        $.evolve({ search: value, seq: $.model.seq + 1 }).run(
          Debounce.make({ seq: $.model.seq + 1 }),
        ),
      SettledSearch: ($, { seq }) =>
        seq !== $.model.seq || $.model.search.trim() === $.model.data.q
          ? $.model
          : requery($, { q: $.model.search.trim() }),
      ChoseView: ($, { view }) => requery($, { view }),
      ChoseSort: ($, { sort }) => requery($, { sort, direction: defaultDirection(sort) }),
      ChoseDirection: ($, { direction }) => requery($, { direction }),
      ChoseGroup: ($, { group }) => requery($, { group }),
      ChoseTag: ($, { tag }) => requery($, { tag }),
      ChoseRepo: ($, { repo }) => requery($, { repo }),
      ClearedFilters: ($) =>
        requery($, { q: "", tag: "", repo: "" }, { search: "", seq: $.model.seq + 1 }),
      LoadedDashboard: ($, { data }) => $.evolve({ data, loading: false }),
      FailedRequest: ($, { message }) => $.evolve({ loading: false, notice: message }),

      // Rows
      ToggledFavOpen: ($, { open }) => $.evolve({ favOpen: open }),
      ToggledStar: ($, { id }) => starStep($, id),
      ToggledSelect: ($, { id, checked }) =>
        $.evolve({
          selected: checked
            ? $.model.selected.includes(id)
              ? $.model.selected
              : [...$.model.selected, id]
            : $.model.selected.filter((item) => item !== id),
        }),
      ClearedSelection: ($) => $.evolve({ selected: [] }),
      RequestedArchive: ($, { ids }) => moveToArchive($, ids, "archive"),
      RequestedUnarchive: ($, { ids }) => moveToArchive($, ids, "unarchive"),
      Undid: ($) => {
        const undo = $.model.undo;
        if (undo === null) return $.model;
        return $.evolve({ undo: null, loading: true }).run(
          PostBulk.make({
            ids: undo.ids,
            action: undo.action === "archive" ? "unarchive" : "archive",
            csrf: $.props.chrome.csrf,
          }),
        );
      },
      FinishedPost: ($, { ok, refresh }) =>
        ok && !refresh
          ? $.model
          : ok
            ? reload($)
            : reload($).evolve({ notice: "That change did not save. The list is reloaded." }),
      PickedRowMenu: ($, { id, value }) => {
        const draft = findDraft($.model.data, id);
        const closed = $.evolve({ rowMenu: "" });
        if (draft === undefined) return closed;
        if (value === "open") return closed.run(Go.make({ href: openHref(draft) }));
        if (value === "details") return closed.run(Go.make({ href: draftPath(id) }));
        if (value === "copy") {
          return closed.run(CopyText.make({ text: absoluteLink($.props.chrome, draft) }));
        }
        if (value === "archive" || value === "unarchive") {
          return moveToArchive($, [id], value, { rowMenu: "" });
        }
        if (value === "disable" || value === "enable") {
          return closed.run(
            PostAction.make({
              path: `/dashboard/drafts/${encodeURIComponent(id)}/${value}`,
              csrf: $.props.chrome.csrf,
              refresh: true,
            }),
          );
        }
        return closed;
      },
      CopiedLink: ($, { ok }) =>
        $.run(
          Notify.make({
            id: "copied",
            title: ok ? "Link copied" : "Could not copy the link",
            type: ok ? "success" : "error",
          }),
        ),

      // Keyboard
      MovedCursor: ($, { delta }) => {
        const order = rowOrder($.model.data, $.props.chrome.now);
        if (order.length === 0) return $.model;
        const index = order.findIndex((draft) => draft.draftId === $.model.cursor);
        const next = Math.min(
          order.length - 1,
          Math.max(0, index < 0 ? (delta > 0 ? 0 : order.length - 1) : index + delta),
        );
        const id = order[next]?.draftId ?? "";
        return $.evolve({ cursor: id }).run(RevealElement.make({ selector: rowSelector(id) }));
      },
      PressedEnter: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined ? $.model : $.run(Go.make({ href: draftPath(draft.draftId) }));
      },
      PressedOpen: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined ? $.model : $.run(Go.make({ href: openHref(draft) }));
      },
      PressedSelect: ($) => {
        const id = $.model.cursor;
        if (id === "") return $.model;
        return $.evolve({
          selected: $.model.selected.includes(id)
            ? $.model.selected.filter((item) => item !== id)
            : [...$.model.selected, id],
        });
      },
      PressedStar: ($) =>
        cursorDraft($.model) === undefined ? $.model : starStep($, $.model.cursor),
      PressedArchive: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined ? $.model : archiveOne($, draft);
      },
      FocusedSearch: ($) => $.run(FocusElement.make({ selector: "#pb-search" })),
    },
    view: (h, model) => {
      const chrome = h.props.chrome;
      const page = h.props.page;
      const body = Page.match(page, {
        Dashboard: () => dashboardPage(h, chrome, model),
        Keys: ({ keys }) => keysPage(h, chrome, keys),
        Activate: ({ activate }) => activatePage(h, chrome, activate),
      });
      const crumb = Page.match(page, {
        Dashboard: () => "Drafts",
        Keys: () => "API keys",
        Activate: () => "Activate CLI",
      });
      return PbToastHost(h, {
        action: { type: "undo", label: "Undo", onPress: Msg.Undid() },
        children: [shell(h, chrome, model, crumb, body), palette(h, chrome, model)],
      });
    },
    subscriptions: ({ model, props }) => {
      const dashboard = Page.is("Dashboard")(props.page) && !model.palette;
      return [
        HtmlSubscription.keySequences([
          {
            key: "k",
            mod: true,
            message: model.palette ? Msg.ClosedPalette() : Msg.OpenedPalette(),
            whileTyping: true,
            whileModal: true,
          },
          ...(dashboard
            ? [
                { key: "j", message: Msg.MovedCursor({ delta: 1 }) },
                { key: "k", message: Msg.MovedCursor({ delta: -1 }) },
                { key: "o", message: Msg.PressedOpen() },
                { key: "x", message: Msg.PressedSelect() },
                { key: "f", message: Msg.PressedStar() },
                { key: "s", message: Msg.PressedStar() },
                { key: "e", message: Msg.PressedArchive() },
                { key: "/", message: Msg.FocusedSearch() },
                ...(model.cursor === "" ? [] : [{ key: "Enter", message: Msg.PressedEnter() }]),
                ...(model.undo === null ? [] : [{ key: "z", message: Msg.Undid() }]),
              ]
            : []),
        ]),
      ];
    },
  })
  .pipe(Component.provide(ManagementCommands.pipe(Layer.provideMerge(Toaster.layer))));
