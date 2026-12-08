/**
 * `ManagementApp`: the one component behind the dashboard, the keys page, the activate page and the
 * command palette. The server renders it from `AppProps`; the browser hydrates the same props.
 * Everything outside the view goes through the `Browser` service, so tests swap in a fake.
 */
import { Effect, Layer, Schema } from "effect";
import { fromEffect } from "effect/Stream";
import { Command, Component, Subscription } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { Toaster } from "effect/ui/kit";
import { PbToastHost } from "../design-system/index.ts";
import { Browser } from "./browser.ts";
import { Model, Msg, UndoAction, type UndoEntry } from "./messages.ts";
import {
  AppProps,
  type Chrome,
  type DashboardData,
  DetailData,
  dashPath,
  defaultDirection,
  type Draft,
  draftPath,
  normalizeDashboard,
  normalizeSharing,
  openHref,
  pathPrefix,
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
import { connectPage } from "./connect.ts";
import { detailPage } from "./detail.ts";
import { pickValue, sharePage } from "./share.ts";
import { activatePage, dashboardPage, keysPage, palette, shell } from "./views.ts";

/**
 * The page scrolling 12px or more under an open anchored overlay. It waits 250ms first, so the
 * scroll that brought the trigger into view as the overlay opened does not close it.
 */
const scrollGate = { openedAt: 0, from: 0 };
const pageScroll = HtmlSubscription.onWindow("scroll", ({ top }) => {
  if (Date.now() - scrollGate.openedAt < 250) {
    scrollGate.from = top;
    return undefined;
  }
  return Math.abs(top - scrollGate.from) >= 12 ? Msg.ScrolledPage() : undefined;
});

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

export class DismissToast extends Command.Service<DismissToast>()("pressbed/ui/DismissToast", {
  args: { id: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;
      return ({ id }): Effect.Effect<Msg> => toaster.close(id).pipe(Effect.as(Msg.Ignored()));
    }),
  );
}

/** Flip the shown theme. Under "system" it reads which theme the page shows first. */
export class FlipTheme extends Command.Service<FlipTheme>()("pressbed/ui/FlipTheme", {
  args: {},
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return (): Effect.Effect<Msg> =>
        browser.shownTheme.pipe(
          Effect.map((shown) => Msg.ChoseTheme({ theme: shown === "light" ? "dark" : "light" })),
        );
    }),
  );
}

/** Enter on the cursor row, unless focus is on a control that handles Enter itself. */
export class OpenCursor extends Command.Service<OpenCursor>()("pressbed/ui/OpenCursor", {
  args: { href: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ href }): Effect.Effect<Msg> =>
        Effect.gen(function* () {
          if (yield* browser.focusHandlesEnter) return Msg.Ignored();
          yield* browser.navigate(href);
          return Msg.Ignored();
        });
    }),
  );
}

/** A draft detail change (with or without a JSON body), rolling back on failure. */
export class PostBody extends Command.Service<PostBody>()("pressbed/ui/PostBody", {
  args: {
    path: Schema.String,
    csrf: Schema.String,
    body: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    previous: DetailData,
  },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ path, csrf, body, previous }): Effect.Effect<Msg> =>
        browser
          .post(path, csrf, body === null ? undefined : body)
          .pipe(Effect.map((ok) => Msg.FinishedDetail({ ok, previous })));
    }),
  );
}

/** A sharing change. The reply is the new sharing JSON. */
export class PostSharing extends Command.Service<PostSharing>()("pressbed/ui/PostSharing", {
  args: {
    path: Schema.String,
    csrf: Schema.String,
    body: Schema.Record(Schema.String, Schema.String),
  },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ path, csrf, body }): Effect.Effect<Msg> =>
        browser
          .postJson(path, csrf, body)
          .pipe(
            Effect.map((raw) =>
              raw === undefined
                ? Msg.FailedRequest({ message: "That sharing change did not save. Try again." })
                : Msg.LoadedSharing({ sharing: normalizeSharing(raw) }),
            ),
          );
    }),
  );
}

/** Delete a draft, then go to the dashboard. */
export class DeleteDraft extends Command.Service<DeleteDraft>()("pressbed/ui/DeleteDraft", {
  args: { id: Schema.String, csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ id, csrf }): Effect.Effect<Msg> =>
        Effect.gen(function* () {
          const ok = yield* browser.post(
            `/dashboard/drafts/${encodeURIComponent(id)}/delete`,
            csrf,
          );
          if (!ok) return Msg.FailedRequest({ message: "Pressbed could not delete the draft." });
          yield* browser.navigate("/dashboard");
          return Msg.Ignored();
        });
    }),
  );
}

/** Copy text for one copy button, which then shows "Copied". */
export class CopyKey extends Command.Service<CopyKey>()("pressbed/ui/CopyKey", {
  args: { key: Schema.String, text: Schema.String, note: Schema.optional(Schema.String) },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ key, text, note }): Effect.Effect<Msg> =>
        browser
          .copy(text)
          .pipe(
            Effect.map((ok) =>
              note === undefined ? Msg.Copied({ key, ok }) : Msg.Copied({ key, ok, note }),
            ),
          );
    }),
  );
}

/** Share a link through the browser's native share sheet. */
export class ShareLink extends Command.Service<ShareLink>()("pressbed/ui/ShareLink", {
  args: { title: Schema.String, url: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const browser = yield* Browser;
      return ({ title, url }): Effect.Effect<Msg> =>
        browser.share({ title, url }).pipe(Effect.map((outcome) => Msg.FinishedShare({ outcome })));
    }),
  );
}

/** "Copied" goes back to "Copy link" after 1.5 seconds. */
export class ResetCopy extends Command.Service<ResetCopy>()("pressbed/ui/ResetCopy", {
  args: { seq: Schema.Number },
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ seq }): Effect.Effect<Msg> =>
      Effect.sleep("1500 millis").pipe(Effect.as(Msg.ResetCopied({ seq }))),
    ),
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
  DismissToast.layer,
  FlipTheme.layer,
  OpenCursor.layer,
  PostBody.layer,
  PostSharing.layer,
  DeleteDraft.layer,
  CopyKey.layer,
  ShareLink.layer,
  ResetCopy.layer,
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
  const detail = Page.is("Detail")(props.page) ? props.page.detail : null;
  const sharing =
    detail !== null
      ? detail.sharing
      : Page.is("Share")(props.page)
        ? props.page.share.sharing
        : null;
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
    undos: [],
    toastSeq: 0,
    detail,
    sharing,
    shareOpen: false,
    moreMenu: false,
    deleteOpen: false,
    deleteText: "",
    auditVersion: 0,
    copied: "",
    copySeq: 0,
    canShare: false,
    tagInput: "",
    inviteOpen: false,
    inviteInput: "",
    invitePick: null,
    inviteRole: "viewer",
    openSelect: "",
    connectTab: "npx",
    busy: false,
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

/** Every popover that anchors to the page, all closed. Spread it first to open one and shut its peers. */
const PEER_POPOVERS = {
  account: false,
  filter: false,
  display: false,
  rowMenu: "",
  moreMenu: false,
} as const;

/** Undo toasts kept at once. Older entries have closed toasts. */
const UNDO_LIMIT = 10;

const undoToast = (id: string, ids: ReadonlyArray<string>, action: UndoAction) => ({
  id,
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
) => {
  if (ids.length === 0) return $.model;
  const seq = $.model.toastSeq + 1;
  const entry: UndoEntry = { toastId: `undo:${seq}`, ids: [...ids], action };
  return $.evolve({
    ...extra,
    data: removeLocal($.model.data, ids),
    selected: [],
    undos: [...$.model.undos, entry].slice(-UNDO_LIMIT),
    toastSeq: seq,
  }).run(
    Notify.make(undoToast(entry.toastId, ids, action)),
    PostBulk.make({ ids, action, csrf: $.props.chrome.csrf }),
  );
};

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

const draftAction = (id: string, action: string): string =>
  `/dashboard/drafts/${encodeURIComponent(id)}/${action}`;

const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
const MAX_TAGS_PER_DRAFT = 10;

/** The draft page: flip a local field, then post the change with rollback on failure. */
const detailStep = (
  $: U,
  change: Partial<DetailData>,
  action: string,
  body?: Readonly<Record<string, string>>,
  extra: Partial<Model> = {},
) => {
  const detail = $.model.detail;
  if (detail === null) return $.model;
  const path = draftAction(detail.draftId, action);
  return $.evolve({
    ...extra,
    notice: "",
    detail: { ...detail, ...change },
    moreMenu: false,
    openSelect: "",
  }).run(
    PostBody.make({
      path,
      csrf: $.props.chrome.csrf,
      body: body === undefined ? null : body,
      previous: detail,
    }),
  );
};

/** Archive or unarchive the open draft, with an Undo toast. */
const archiveDetail = ($: U, action: UndoAction) => {
  const detail = $.model.detail;
  if (detail === null) return $.model;
  const seq = $.model.toastSeq + 1;
  const entry: UndoEntry = { toastId: `undo:${seq}`, ids: [detail.draftId], action };
  return $.evolve({
    detail: { ...detail, archived: action === "archive" },
    moreMenu: false,
    openSelect: "",
    undos: [...$.model.undos, entry].slice(-UNDO_LIMIT),
    toastSeq: seq,
  }).run(
    Notify.make(undoToast(entry.toastId, [detail.draftId], action)),
    PostBulk.make({ ids: [detail.draftId], action, csrf: $.props.chrome.csrf }),
  );
};

/** The draft the share panel changes. */
const sharingDraft = (model: Model): string =>
  model.sharing?.draftId ?? model.detail?.draftId ?? "";

const shareStep = (
  $: U,
  action: string,
  body: Readonly<Record<string, string>>,
  extra: Partial<Model> = {},
) => {
  const id = sharingDraft($.model);
  if (id === "") return $.model;
  return $.evolve({ ...extra, busy: true, openSelect: "" }).run(
    PostSharing.make({ path: draftAction(id, action), csrf: $.props.chrome.csrf, body }),
  );
};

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
      // A confirm dialog blocks the palette. Anything else gives way to it.
      OpenedPalette: ($) =>
        $.model.deleteOpen
          ? $.model
          : $.evolve({
              ...PEER_POPOVERS,
              palette: true,
              query: "",
              highlighted: "",
              shareOpen: false,
              auditVersion: 0,
              openSelect: "",
              inviteOpen: false,
            }),
      ClosedPalette: ($) => $.evolve({ ...CLOSED }),
      EditedPalette: ($, { value }) => $.evolve({ query: value }),
      HighlightedPalette: ($, { value }) => $.evolve({ highlighted: value ?? "" }),
      PickedPalette: ($, { value }) => {
        const items = paletteItems($.props.chrome, $.model.data, $.model.theme, $.model.query);
        const item = items.find((entry) => entry.value === value);
        return item === undefined ? $.evolve({ ...CLOSED }) : chooseItem($, item);
      },

      // Overlays
      // Opening one popover closes its peers, so two never stack.
      SetAccount: ($, { open }) =>
        $.evolve(open ? { ...PEER_POPOVERS, account: true } : { account: false }),
      SetFilter: ($, { open }) =>
        $.evolve(open ? { ...PEER_POPOVERS, filter: true } : { filter: false }),
      SetDisplay: ($, { open }) =>
        $.evolve(open ? { ...PEER_POPOVERS, display: true } : { display: false }),
      // An anchored overlay never outlives the page scrolling under it. Selects live in a modal that
      // scrolls itself, and a dialog or the invite combobox must survive the keyboard's scroll.
      ScrolledPage: ($) => $.evolve(PEER_POPOVERS),
      SetRowMenu: ($, { id, open }) =>
        $.evolve(
          open
            ? { ...PEER_POPOVERS, rowMenu: id }
            : { rowMenu: $.model.rowMenu === id ? "" : $.model.rowMenu },
        ),
      ChoseTheme: ($, { theme }) =>
        $.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.chrome.csrf })),
      ToggledTheme: ($) =>
        $.model.theme === "system"
          ? $.run(FlipTheme.make({}))
          : $.evolve({ theme: $.model.theme === "light" ? "dark" : "light" }).run(
              SaveTheme.make({
                theme: $.model.theme === "light" ? "dark" : "light",
                csrf: $.props.chrome.csrf,
              }),
            ),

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
      FailedRequest: ($, { message }) => $.evolve({ loading: false, busy: false, notice: message }),

      // Rows
      ToggledFavOpen: ($, { open }) => $.evolve({ favOpen: open }),
      ToggledStar: ($, { id }) => {
        const detail = $.model.detail;
        if (detail === null || !Page.is("Detail")($.props.page)) return starStep($, id);
        return detailStep(
          $,
          { favorite: !detail.favorite },
          detail.favorite ? "unfavorite" : "favorite",
        );
      },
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
      Undid: ($, { toastId }) => {
        const undo = $.model.undos.find((entry) => entry.toastId === toastId);
        if (undo === undefined) return $.run(DismissToast.make({ id: toastId }));
        const detail = $.model.detail;
        return $.evolve({
          undos: $.model.undos.filter((entry) => entry.toastId !== toastId),
          ...(detail === null
            ? { loading: true }
            : { detail: { ...detail, archived: undo.action !== "archive" } }),
        }).run(
          DismissToast.make({ id: toastId }),
          PostBulk.make({
            ids: undo.ids,
            action: undo.action === "archive" ? "unarchive" : "archive",
            csrf: $.props.chrome.csrf,
          }),
        );
      },
      FinishedPost: ($, { ok, refresh }) =>
        !Page.is("Dashboard")($.props.page)
          ? ok
            ? $.model
            : $.evolve({ notice: "That change did not save. Reload the page and try again." })
          : ok && !refresh
            ? $.model
            : ok
              ? reload($)
              : reload($).evolve({ notice: "That change did not save. The list is reloaded." }),
      FinishedDetail: ($, { ok, previous }) =>
        ok
          ? $.model
          : $.evolve({
              detail: previous,
              notice: "That change did not save. Try again.",
            }),
      PickedRowMenu: ($, { id, value }) => {
        const draft = findDraft($.model.data, id);
        const closed = $.evolve({ rowMenu: "" });
        if (draft === undefined) return closed;
        if (value === "open") return closed.run(Go.make({ href: openHref(draft) }));
        if (value === "details") return closed.run(Go.make({ href: draftPath(id) }));
        if (value === "share") {
          const back = encodeURIComponent(dashPath(queryOf($.model.data)));
          return closed.run(Go.make({ href: `${draftPath(id)}/share?return=${back}` }));
        }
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
        if (draft === undefined) return $.model;
        const href = $.model.data.view === "shared" ? openHref(draft) : draftPath(draft.draftId);
        return $.run(OpenCursor.make({ href }));
      },
      PressedEscape: ($) =>
        $.model.selected.length === 0 && $.model.cursor === ""
          ? $.model
          : $.evolve({ selected: [], cursor: "" }),
      PressedOpen: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined ? $.model : $.run(Go.make({ href: openHref(draft) }));
      },
      PressedSelect: ($) => {
        const id = $.model.cursor;
        if (id === "" || $.model.data.view === "shared") return $.model;
        return $.evolve({
          selected: $.model.selected.includes(id)
            ? $.model.selected.filter((item) => item !== id)
            : [...$.model.selected, id],
        });
      },
      PressedStar: ($) =>
        cursorDraft($.model) === undefined || $.model.data.view === "shared"
          ? $.model
          : starStep($, $.model.cursor),
      PressedArchive: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined || $.model.data.view === "shared"
          ? $.model
          : archiveOne($, draft);
      },
      FocusedSearch: ($) => $.run(FocusElement.make({ selector: "#pb-search" })),

      // Draft detail
      SetShare: ($, { open, reason }) => {
        // Escape or an outside press while an inner popup is open closes only that popup.
        const inner = $.model.inviteOpen || $.model.openSelect !== "";
        if (!open && inner && (reason === "escape-key" || reason === "outside-press")) {
          return $.evolve({ inviteOpen: false, openSelect: "" });
        }
        return $.evolve({ shareOpen: open, moreMenu: false, openSelect: "", inviteOpen: false });
      },
      SetMoreMenu: ($, { open }) =>
        $.evolve(open ? { ...PEER_POPOVERS, moreMenu: true } : { moreMenu: false }),
      PickedMore: ($, { value }) => {
        const detail = $.model.detail;
        const closed = $.evolve({ moreMenu: false, openSelect: "" });
        if (detail === null) return closed;
        if (value === "raw") return closed.run(Go.make({ href: detail.rawUrl }));
        if (detail.role !== "owner") return closed;
        if (value === "archive" || value === "unarchive") return archiveDetail($, value);
        if (value === "disable" || value === "enable") {
          return detailStep($, { disabled: value === "disable" }, value);
        }
        return closed;
      },
      SetDelete: ($, { open }) =>
        $.evolve({ deleteOpen: open, deleteText: "", moreMenu: false, openSelect: "" }),
      EditedDelete: ($, { value }) => $.evolve({ deleteText: value }),
      ConfirmedDelete: ($) => {
        const detail = $.model.detail;
        if (detail === null || detail.role !== "owner") return $.model;
        if ($.model.deleteText.trim().toLowerCase() !== "delete") return $.model;
        return $.evolve({ busy: true }).run(
          DeleteDraft.make({ id: detail.draftId, csrf: $.props.chrome.csrf }),
        );
      },
      SetAudit: ($, { version }) => $.evolve({ auditVersion: version }),
      Copy: ($, { key, text, note }) =>
        $.run(CopyKey.make(note === undefined ? { key, text } : { key, text, note })),
      Copied: ($, { key, ok, note }) => {
        if (!ok) {
          return $.run(
            Notify.make({ id: "copied", title: "Could not copy the link", type: "error" }),
          );
        }
        const seq = $.model.copySeq + 1;
        const next = $.evolve({ copied: key, copySeq: seq });
        const trimmed = (note ?? "").trim();
        return trimmed === ""
          ? next.run(ResetCopy.make({ seq }))
          : next.run(
              ResetCopy.make({ seq }),
              Notify.make({ id: "copied", title: `Link copied · ${trimmed}`, type: "success" }),
            );
      },
      ResetCopied: ($, { seq }) => (seq === $.model.copySeq ? $.evolve({ copied: "" }) : $.model),
      DetectedShare: ($, { available }) =>
        available === $.model.canShare ? $.model : $.evolve({ canShare: available }),
      Shared: ($, { title, url }) => (url === "" ? $.model : $.run(ShareLink.make({ title, url }))),
      FinishedShare: ($, { outcome }) =>
        outcome === "failed"
          ? $.run(Notify.make({ id: "shared", title: "Could not share the link", type: "error" }))
          : $.model,
      EditedTag: ($, { value }) => $.evolve({ tagInput: value }),
      AddedTag: ($) => {
        const detail = $.model.detail;
        const tag = $.model.tagInput.trim().toLowerCase();
        if (detail === null || tag === "") return $.model;
        if (detail.tags.includes(tag)) return $.evolve({ tagInput: "", notice: "" });
        if (!TAG_RE.test(tag)) {
          return $.evolve({
            notice:
              "Tags must be 1 to 32 lowercase letters, digits, dots, underscores, or hyphens.",
          });
        }
        if (detail.tags.length >= MAX_TAGS_PER_DRAFT) {
          return $.evolve({
            notice: `A draft can hold at most ${MAX_TAGS_PER_DRAFT} tags.`,
          });
        }
        return detailStep(
          $,
          { tags: [...detail.tags, tag] },
          "tags",
          { add_tag: tag },
          {
            tagInput: "",
          },
        );
      },
      RemovedTag: ($, { tag }) => {
        const detail = $.model.detail;
        if (detail === null) return $.model;
        return detailStep($, { tags: detail.tags.filter((item) => item !== tag) }, "tags", {
          remove_tag: tag,
        });
      },

      // Share panel
      SetInvite: ($, { open }) =>
        $.evolve(open ? { inviteOpen: true, openSelect: "" } : { inviteOpen: false }),
      EditedInvite: ($, { value }) => $.evolve({ inviteInput: value, invitePick: null }),
      PickedInvite: ($, { value }) => {
        const pick = $.model.sharing?.picks.find(
          (item) => pickValue(item.type, item.value) === value,
        );
        return $.evolve({
          invitePick: value,
          inviteInput: pick === undefined ? $.model.inviteInput : pick.name,
          inviteOpen: false,
        });
      },
      ChoseInviteRole: ($, { role }) =>
        $.evolve({ inviteRole: role === "editor" ? "editor" : "viewer", openSelect: "" }),
      Invited: ($) => {
        const pick =
          $.model.invitePick === null
            ? undefined
            : $.model.sharing?.picks.find(
                (item) => pickValue(item.type, item.value) === $.model.invitePick,
              );
        const text = $.model.inviteInput.trim();
        if (pick === undefined && text === "") return $.model;
        const body =
          pick === undefined
            ? { type: "auto", value: text, role: $.model.inviteRole }
            : { type: pick.type, value: pick.value, role: $.model.inviteRole };
        return shareStep($, "sharing/grants", body, {
          inviteInput: "",
          invitePick: null,
          inviteOpen: false,
        });
      },
      SetSelect: ($, { key, open }) =>
        open
          ? $.evolve({ openSelect: key, inviteOpen: false })
          : $.evolve({ openSelect: $.model.openSelect === key ? "" : $.model.openSelect }),
      ChoseGrantRole: ($, { type, value, role }) =>
        shareStep($, "sharing/grants", { type, value, role }),
      Revoked: ($, { type, value }) => shareStep($, "sharing/revoke", { type, value }),
      ChoseAccess: ($, { value }) => shareStep($, "sharing", { visibility: value }),
      ChoseWorkspace: ($, { value }) => shareStep($, "sharing", { workspace: value }),
      LoadedSharing: ($, { sharing }) =>
        $.evolve({
          sharing,
          busy: false,
          notice: "",
          ...($.model.detail === null ? {} : { detail: { ...$.model.detail, sharing } }),
        }),

      // Connect
      ChoseConnectTab: ($, { value }) => $.evolve({ connectTab: value }),
    },
    view: (h, model) => {
      const chrome = h.props.chrome;
      const page = h.props.page;
      const body = Page.match(page, {
        Dashboard: () => dashboardPage(h, chrome, model),
        Keys: ({ keys }) => keysPage(h, chrome, keys),
        Activate: ({ activate }) => activatePage(h, chrome, activate),
        Detail: ({ detail }) => detailPage(h, chrome, model, detail),
        Share: ({ share }) => sharePage(h, chrome, model, share),
        Connect: ({ connect }) => connectPage(h, chrome, model, connect),
      });
      const drafts = { label: "Drafts", href: `${pathPrefix(chrome.baseUrl)}/dashboard` };
      const crumb = Page.match(page, {
        Dashboard: () => "Drafts",
        Keys: () => "API keys",
        Activate: () => "Activate CLI",
        Detail: ({ detail }) => [drafts, { label: (model.detail ?? detail).title }],
        Share: ({ share }) => [
          drafts,
          {
            label: share.title,
            href: draftPath(share.sharing.draftId, pathPrefix(chrome.baseUrl)),
          },
          { label: "Share" },
        ],
        Connect: () => "Connect",
      });
      return PbToastHost(h, {
        action: {
          type: "undo",
          label: "Undo",
          onPress: (toast) => Msg.Undid({ toastId: toast.id }),
        },
        children: [shell(h, chrome, model, crumb, body), palette(h, chrome, model)],
      });
    },
    subscriptions: ({ model, props }) => {
      // Shortcuts stay off while the palette, a popover or a row menu has the keyboard.
      const dashboard =
        Page.is("Dashboard")(props.page) &&
        !model.palette &&
        !model.account &&
        !model.filter &&
        !model.display &&
        model.rowMenu === "";
      const lastUndo = model.undos.at(-1);
      const floating =
        model.account || model.filter || model.display || model.rowMenu !== "" || model.moreMenu;
      if (!floating) scrollGate.openedAt = 0;
      else if (scrollGate.openedAt === 0) {
        scrollGate.openedAt = Date.now();
        scrollGate.from = typeof window === "undefined" ? 0 : window.scrollY;
      }
      return [
        ...(floating ? [pageScroll] : []),
        HtmlSubscription.keySequences([
          // Off only while the delete confirm is open: it needs a deliberate answer. Over any
          // other overlay the shortcut still toggles the palette.
          ...(model.deleteOpen
            ? []
            : [
                {
                  key: "k",
                  mod: true,
                  message: model.palette ? Msg.ClosedPalette() : Msg.OpenedPalette(),
                  whileTyping: true,
                  whileModal: true,
                },
              ]),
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
                ...(model.selected.length === 0 && model.cursor === ""
                  ? []
                  : [{ key: "Escape", message: Msg.PressedEscape() }]),
                ...(lastUndo === undefined
                  ? []
                  : [{ key: "z", message: Msg.Undid({ toastId: lastUndo.toastId }) }]),
              ]
            : []),
        ]),
        ...(Page.is("Detail")(props.page) || Page.is("Share")(props.page)
          ? [
              Subscription.make(
                "native-share",
                fromEffect(
                  Effect.flatMap(Browser, (browser) => browser.canShare).pipe(
                    Effect.map((available) => Msg.DetectedShare({ available })),
                  ),
                ),
              ),
            ]
          : []),
      ];
    },
  })
  .pipe(Component.provide(ManagementCommands.pipe(Layer.provideMerge(Toaster.layer))));
