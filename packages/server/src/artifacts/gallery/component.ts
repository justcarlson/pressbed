/**
 * `Gallery`: the artifact library page. The server renders it from `GalleryProps`; the browser
 * hydrates the same props. Every filter, search and page step is local state over the list the
 * server sent. Writes (create, file in a folder, archive) go through `GalleryWrite`; the theme, the
 * address bar and focus go through `Browser`. Tests swap in fakes for both.
 */
import { type Context, Effect, Layer, Option, Schema } from "effect";
import { Command, Component, type View } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { Button, Icon, IconButton, Input, PbDialog, PbMenu } from "../../design-system/index.ts";
import { Browser } from "../../ui/browser.ts";
import { pathPrefix, Theme } from "../../ui/model.ts";
import { GalleryWrite } from "./host.ts";
import {
  ARCHIVE_FOLDER,
  attentionItems,
  breadcrumbOf,
  CREATE_TYPES,
  cleanFolder,
  dayOf,
  filtered,
  folderCounts,
  GalleryProps,
  hrefOf,
  initialModel,
  isArchived,
  type Item,
  itemsIn,
  liveItems,
  Model,
  Msg,
  PAGE_SIZE,
  pageOfItems,
  RECENT_LIMIT,
  TYPE_TABS,
  titleOf,
  typeCounts,
} from "./model.ts";
import { Thumb } from "./thumb.ts";

type H = View.WithTags<Msg, GalleryProps, Html.Elements>;
type U = Component.Update<Model, Msg, never, GalleryProps>;

// ---------------------------------------------------------------------------------------------
// Commands. Each one answers the component's own message, `Msg.Ignored` when nothing follows.
// ---------------------------------------------------------------------------------------------

const handler = <I, S, A, R>(
  service: Context.Key<I, S>,
  handle: (args: A, service: S) => R,
): Effect.Effect<(args: A) => R, never, I> =>
  Effect.map(service, (live) => (args: A) => handle(args, live));

const done = (effect: Effect.Effect<unknown>): Effect.Effect<Msg> =>
  Effect.as(effect, Msg.Ignored());

export class Go extends Command.Service<Go>()("pressbed/gallery/Go", {
  args: { href: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ href }, browser) => done(browser.navigate(href))),
  );
}

export class FocusSearch extends Command.Service<FocusSearch>()("pressbed/gallery/FocusSearch", {
  args: {},
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, (_args: object, browser) => done(browser.focus("#pb-g-search"))),
  );
}

export class SaveTheme extends Command.Service<SaveTheme>()("pressbed/gallery/SaveTheme", {
  args: { theme: Theme, csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ theme, csrf }, browser) =>
      done(
        browser
          .applyTheme(theme)
          .pipe(
            Effect.andThen(
              csrf === "" ? Effect.void : browser.post("/dashboard/theme", csrf, { theme }),
            ),
          ),
      ),
    ),
  );
}

const Created = Schema.Struct({
  artifact: Schema.Struct({ id: Schema.String, slug: Schema.NullOr(Schema.String) }),
});

/** The failure sentence for a write the server turned down. */
const failureOf = (status: number, action: string): string =>
  status === 403 ? `You can't ${action} here.` : `Could not ${action}. Try again.`;

const decodeCreated = Schema.decodeUnknownOption(Created);

export class CreateArtifact extends Command.Service<CreateArtifact>()(
  "pressbed/gallery/CreateArtifact",
  {
    args: { csrf: Schema.String, title: Schema.String, type: Schema.String },
    success: Msg,
  },
) {
  static readonly layer = this.toLayer(
    handler(GalleryWrite, ({ csrf, title, type }, host) =>
      host.write("POST", "/api/a", csrf, title === "" ? { type } : { type, title }).pipe(
        Effect.map((result) => {
          const created = decodeCreated(result.data);
          if (!result.ok || Option.isNone(created)) {
            return Msg.FinishedNew({
              ok: false,
              href: "",
              message: failureOf(result.status, "create an artifact"),
            });
          }
          const { id, slug } = created.value.artifact;
          return Msg.FinishedNew({
            ok: true,
            href: `/f/${encodeURIComponent(slug ?? id)}`,
            message: "",
          });
        }),
      ),
    ),
  );
}

export class PatchArtifact extends Command.Service<PatchArtifact>()(
  "pressbed/gallery/PatchArtifact",
  {
    args: {
      id: Schema.String,
      ref: Schema.String,
      csrf: Schema.String,
      folder: Schema.NullOr(Schema.String),
      previous: Schema.NullOr(Schema.String),
    },
    success: Msg,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    handler(GalleryWrite, ({ id, ref, csrf, folder, previous }, host) =>
      host.write("PATCH", `/api/a/${encodeURIComponent(ref)}`, csrf, { folder }).pipe(
        Effect.map((result) =>
          Msg.FinishedPatch({
            id,
            ok: result.ok,
            previous,
            message: result.ok ? "" : failureOf(result.status, "change this artifact"),
          }),
        ),
      ),
    ),
  );
}

export const GalleryCommands = Layer.mergeAll(
  Go.layer,
  FocusSearch.layer,
  SaveTheme.layer,
  CreateArtifact.layer,
  PatchArtifact.layer,
);

// ---------------------------------------------------------------------------------------------
// Update helpers
// ---------------------------------------------------------------------------------------------

const withFolder = (items: ReadonlyArray<Item>, id: string, folder: string | null) =>
  items.map((item) => (item.id === id ? { ...item, folder } : item));

/** Move one artifact to `folder` (`null` takes it out of every folder) and tell the server. */
const refile = ($: U, id: string, folder: string | null) => {
  const item = $.model.items.find((entry) => entry.id === id);
  if (item === undefined || !$.props.writable) return $.evolve({ menu: "", fileFor: "" });
  return $.evolve({ items: withFolder($.model.items, id, folder), menu: "", fileFor: "" }).run(
    PatchArtifact.make({
      id,
      ref: item.ref,
      csrf: $.props.csrf,
      folder,
      previous: item.folder,
    }),
  );
};

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

const row = (h: H, key: string, on: boolean) =>
  h.button
    .key(key)
    .class("pb-g-row")
    .attrs({ type: "button", "aria-current": on ? "true" : undefined });

const sidebar = (h: H, model: Model, prefix: string) => {
  const live = liveItems(model.items);
  const archived = model.items.filter(isArchived).length;
  const types = typeCounts(model.items);
  const folders = folderCounts(model.items);
  const scopeRow = (scope: "recent" | "all" | "archive", label: string, count: number) =>
    row(h, `scope:${scope}`, model.scope === scope && model.type === "all")
      .on("click", Msg.ChoseScope({ scope, folder: "" }))
      .children(
        Icon(h, scope === "archive" ? "archive" : scope === "recent" ? "clock" : "fileText"),
        h.span.class("pb-g-row-label").children(label),
        h.span.class("pb-g-row-count").children(String(count)),
      );
  const groupHead = (group: "types" | "folders", label: string, open: boolean) =>
    row(h, `group:${group}`, false)
      .attr("aria-expanded", open ? "true" : "false")
      .on("click", Msg.ToggledGroup({ group }))
      .children(
        Icon(h, open ? "chevronDown" : "chevronRight"),
        h.span.class("pb-g-row-label").children(label),
      );
  return h.aside
    .class("pb-g-side", model.sidebar ? "is-open" : "")
    .attr("aria-label", "Library")
    .children(
      h.div.class("pb-g-s-head").children(
        h.span.class("pb-g-mark").attr("aria-hidden", "true").children("P"),
        h.span
          .class("pb-g-s-title")
          .children(h.b.children("Artifacts"), h.span.children("Library")),
        IconButton(h, {
          icon: "x",
          label: "Close library",
          onPress: Msg.SetSidebar({ open: false }),
        }).class("pb-g-s-close"),
      ),
      h.nav
        .class("pb-g-s-scroll")
        .attr("aria-label", "Library sections")
        .children(
          h.div
            .class("pb-g-sec")
            .children(
              scopeRow("recent", "Recent", Math.min(live.length, RECENT_LIMIT)),
              scopeRow("all", "All artifacts", live.length),
              scopeRow("archive", "Archive", archived),
            ),
          h.div.class("pb-g-sec").children(
            groupHead("types", "Types", model.typesOpen),
            model.typesOpen &&
              h.div.class("pb-g-kids").children(
                types.map(({ name, count }) =>
                  row(h, `type:${name}`, model.type === name)
                    .on("click", Msg.ChoseLibraryType({ type: name }))
                    .children(
                      h.span.class("pb-g-row-label").children(name),
                      h.span.class("pb-g-row-count").children(String(count)),
                    ),
                ),
              ),
          ),
          h.div.class("pb-g-sec").children(
            groupHead("folders", "Folders", model.foldersOpen),
            model.foldersOpen &&
              h.div.class("pb-g-kids").children(
                folders.length === 0 &&
                  h.span.key("none").class("pb-g-row").children("No folders yet"),
                folders.flatMap(({ name, count }) => {
                  const open = model.openFolders.includes(name);
                  return [
                    h.div
                      .key(`folder:${name}`)
                      .class("pb-g-folder")
                      .children(
                        h.button
                          .class("pb-g-chev")
                          .attrs({
                            type: "button",
                            "aria-expanded": open ? "true" : "false",
                            "aria-label": `${open ? "Collapse" : "Expand"} ${name}`,
                          })
                          .on("click", Msg.ToggledFolder({ name }))
                          .children(Icon(h, "chevronRight")),
                        h.button
                          .class("pb-g-row")
                          .attrs({
                            type: "button",
                            "aria-current":
                              model.scope === "folder" && model.folder === name
                                ? "true"
                                : undefined,
                          })
                          .on("click", Msg.ChoseScope({ scope: "folder", folder: name }))
                          .children(
                            Icon(h, "folder"),
                            h.span.class("pb-g-row-label").children(name),
                            h.span.class("pb-g-row-count").children(String(count)),
                          ),
                      ),
                    ...(open
                      ? itemsIn(model.items, name).map((item) =>
                          h.a
                            .key(`file:${name}:${item.id}`)
                            .class("pb-g-row is-nested")
                            .attr("href", hrefOf(prefix, item))
                            .children(h.span.class("pb-g-row-label").children(titleText(item))),
                        )
                      : []),
                  ];
                }),
              ),
          ),
        ),
      h.div.class("pb-g-s-foot").children(
        h.span.class("pb-g-avatar").attr("aria-hidden", "true").children(h.props.owner.slice(0, 1)),
        h.span.class("pb-g-owner").children(
          h.b.children(h.props.owner),
          h.span
            .class("pb-g-login pb-g-hush")
            .attr("tabindex", "0")
            .children(h.props.login === "" ? "Reader" : h.props.login),
        ),
        h.div
          .class("pb-g-seg")
          .attr("role", "group")
          .attr("aria-label", "Theme")
          .children(
            h.button
              .class("pb-g-seg-btn")
              .attrs({
                type: "button",
                "aria-label": "Light theme",
                title: "Light theme",
                "aria-pressed": model.theme === "light" ? "true" : "false",
              })
              .on("click", Msg.ChoseTheme({ theme: "light" }))
              .children(Icon(h, "sun")),
            h.button
              .class("pb-g-seg-btn")
              .attrs({
                type: "button",
                "aria-label": "Dark theme",
                title: "Dark theme",
                "aria-pressed": model.theme === "dark" ? "true" : "false",
              })
              .on("click", Msg.ChoseTheme({ theme: "dark" }))
              .children(Icon(h, "moon")),
          ),
      ),
    );
};

const titleText = (item: Item): string => (item.title.trim() === "" ? "Untitled" : item.title);

const toolbar = (h: H, model: Model) => {
  const crumbs = breadcrumbOf(model);
  const last = crumbs.length - 1;
  return h.header.class("pb-g-top").children(
    h.div.class("pb-g-left").children(
      h.button
        .class("pb-g-menu")
        .attrs({ type: "button", "aria-label": "Open library", title: "Open library" })
        .on("click", Msg.SetSidebar({ open: true }))
        .children(h.span.class("pb-g-bars")),
      h.nav
        .class("pb-g-crumb")
        .attr("aria-label", "Breadcrumb")
        .children(
          crumbs.flatMap((name, index) => [
            index > 0 &&
              h.span
                .key(`sep:${index}`)
                .class("pb-g-crumb-sep")
                .attr("aria-hidden", "true")
                .children("/"),
            index === last
              ? h.span
                  .key(`c:${index}`)
                  .class("pb-g-crumb-cur")
                  .attr("aria-current", "page")
                  .children(name)
              : index === 0
                ? h.button
                    .key(`c:${index}`)
                    .class("pb-g-crumb-link")
                    .attr("type", "button")
                    .on("click", Msg.ChoseScope({ scope: "recent", folder: "" }))
                    .children(name)
                : h.span.key(`c:${index}`).children(name),
          ]),
        ),
    ),
    h.form
      .class("pb-g-search")
      .attr("role", "search")
      .on("submit", Msg.Ignored(), { preventDefault: true })
      .children(
        Icon(h, "search", { size: 14 }),
        h.input
          .class("pb-input")
          .attrs({
            id: "pb-g-search",
            type: "search",
            name: "q",
            placeholder: "Search artifacts",
            "aria-label": "Search artifacts",
            "aria-keyshortcuts": "/",
            autocomplete: "off",
          })
          .value(model.query)
          .on("input", ({ value }) => Msg.EditedQuery({ value })),
        h.kbd.class("pb-g-kbd").attr("aria-hidden", "true").children("/"),
      ),
    h.div.class("pb-g-right").children(
      h.div
        .class("pb-g-seg")
        .attr("role", "group")
        .attr("aria-label", "Layout")
        .children(
          h.button
            .class("pb-g-seg-btn")
            .attrs({
              type: "button",
              "aria-label": "Grid view",
              title: "Grid view",
              "aria-pressed": model.layout === "grid" ? "true" : "false",
            })
            .on("click", Msg.ChoseLayout({ layout: "grid" }))
            .children(Icon(h, "grid")),
          h.button
            .class("pb-g-seg-btn")
            .attrs({
              type: "button",
              "aria-label": "List view",
              title: "List view",
              "aria-pressed": model.layout === "list" ? "true" : "false",
            })
            .on("click", Msg.ChoseLayout({ layout: "list" }))
            .children(Icon(h, "list")),
        ),
      h.props.writable
        ? Button(h, { variant: "primary", onPress: Msg.SetNew({ open: true }) })
            .class("pb-g-new")
            .attr("aria-label", "New artifact")
            .children(Icon(h, "plus", { size: 16 }), h.span.class("pb-g-new-lbl").children("New"))
        : undefined,
    ),
  );
};

const typeTabs = (h: H, model: Model) =>
  h.div
    .class("pb-g-tabs")
    .attr("role", "group")
    .attr("aria-label", "Filter by type")
    .children(
      ["all", ...TYPE_TABS].map((name) =>
        h.button
          .key(`tab:${name}`)
          .class("pb-g-tab")
          .attrs({ type: "button", "aria-pressed": model.type === name ? "true" : "false" })
          .on("click", Msg.ChoseType({ type: name }))
          .children(name === "all" ? "All" : name),
      ),
    );

const attention = (h: H, model: Model, prefix: string) => {
  const waiting = attentionItems(model);
  if (waiting.length === 0) return undefined;
  return h.div
    .class("pb-g-attn")
    .attrs({ role: "region", "aria-label": "Needs attention" })
    .children(
      Icon(h, "alertTriangle", { size: 16 }),
      h.span.class("pb-g-attn-label").children("Needs attention"),
      h.span.class("pb-g-attn-count").children(`${waiting.length} with the agent`),
      h.ul
        .class("pb-g-attn-links")
        .children(
          waiting
            .slice(0, 3)
            .map((item) =>
              h.li
                .key(item.id)
                .children(h.a.attr("href", hrefOf(prefix, item)).children(titleText(item))),
            ),
        ),
    );
};

const metaOf = (h: H, item: Item) =>
  h.span
    .class("pb-g-meta")
    .children(
      `${item.type} · ${dayOf(item.updatedAt)}${item.folder === null ? "" : ` · ${item.folder}`}`,
      item.attention === "requested" && h.span.class("pb-g-flag").children(" · Agent requested"),
      item.attention === "failed" && h.span.class("pb-g-flag").children(" · Agent failed"),
    );

const actions = (h: H, model: Model, item: Item) => {
  const archived = isArchived(item);
  const fileLabel = "File in folder";
  const archiveLabel = archived ? "Restore" : "Archive";
  const archiveValue = archived ? "restore" : "archive";
  return [
    h.div
      .key(`acts:${item.id}`)
      .class("pb-g-acts")
      .children(
        IconButton(h, {
          icon: "folder",
          label: fileLabel,
          size: "sm",
          onPress: Msg.SetFile({ id: item.id, open: true }),
        }),
        IconButton(h, {
          icon: archived ? "refresh" : "archive",
          label: archiveLabel,
          size: "sm",
          onPress: Msg.PickedMenu({ id: item.id, value: archiveValue }),
        }),
      ),
    h.div
      .key(`more:${item.id}`)
      .class("pb-g-more")
      .children(
        PbMenu(h, {
          key: `menu:${item.id}`,
          open: model.menu === item.id,
          label: "More actions",
          icon: "moreHorizontal",
          items: [
            { value: "file", label: fileLabel, icon: "folder" },
            { value: archiveValue, label: archiveLabel, icon: archived ? "refresh" : "archive" },
          ],
          onOpenChange: (open) => Msg.SetMenu({ id: item.id, open }),
          onPick: (value) => Msg.PickedMenu({ id: item.id, value }),
        }),
      ),
  ];
};

const card = (h: H, model: Model, prefix: string, item: Item) =>
  h.li
    .key(item.id)
    .class("pb-g-card", isArchived(item) ? "is-archived" : "")
    .children(
      h.a
        .class("pb-g-open")
        .attr("href", hrefOf(prefix, item))
        .children(
          Thumb(h, item),
          h.span
            .class("pb-g-body")
            .children(h.span.class("pb-g-name").children(titleText(item)), metaOf(h, item)),
        ),
      h.props.writable && item.role === "owner" ? actions(h, model, item) : undefined,
    );

const emptyState = (h: H, model: Model) => {
  const none = model.items.length === 0;
  const searching = model.query.trim() !== "" || model.type !== "all";
  const [title, hint] = none
    ? [
        "No artifacts yet",
        h.props.writable ? "Use New to start one." : "Nothing is shared with you yet.",
      ]
    : searching
      ? ["No matches", "Try a different search or type."]
      : model.scope === "archive"
        ? ["The archive is empty", "Archived artifacts show up here."]
        : ["Nothing here yet", "File an artifact in this folder to see it."];
  return h.li.key("empty").class("pb-g-empty").children(h.b.children(title), h.span.children(hint));
};

const results = (h: H, model: Model, prefix: string) => {
  const all = filtered(model);
  const page = pageOfItems(model);
  return [
    h.div
      .class("pb-g-head")
      .children(
        h.h1.class("pb-g-title").children(titleOf(model)),
        h.span.class("pb-g-count").children(plural(all.length, "artifact", "artifacts")),
      ),
    h.ul
      .class("pb-g-results", model.layout === "list" ? "is-list" : "")
      .children(
        page.length === 0
          ? [emptyState(h, model)]
          : page.map((item) => card(h, model, prefix, item)),
      ),
    all.length > page.length &&
      h.div
        .class("pb-g-more-row")
        .children(
          Button(h, { onPress: Msg.ShowedMore() }).children(
            `Show ${Math.min(PAGE_SIZE, all.length - page.length)} more`,
          ),
          h.span.children(`${page.length} of ${all.length}`),
        ),
  ];
};

const newDialog = (h: H, model: Model) =>
  PbDialog(h, {
    key: "new",
    open: model.newOpen,
    title: "New artifact",
    description: "Pick a type. You can rename it later.",
    onOpenChange: (open) => (model.busy && !open ? undefined : Msg.SetNew({ open })),
    children: [
      h.form
        .class("pb-g-form")
        .on("submit", Msg.SubmittedNew(), { preventDefault: true })
        .children(
          h.label.class("pb-g-field").children(
            "Title",
            Input(h, {
              value: model.newTitle,
              label: "Title",
              placeholder: "Untitled",
              onUpdate: (value) => Msg.EditedNewTitle({ value }),
            }),
          ),
          h.div.class("pb-g-field").children(
            "Type",
            h.div
              .class("pb-g-chips")
              .attr("role", "group")
              .attr("aria-label", "Type")
              .children(
                CREATE_TYPES.map((name) =>
                  h.button
                    .key(`new:${name}`)
                    .class("pb-g-chip")
                    .attrs({
                      type: "button",
                      "aria-pressed": model.newType === name ? "true" : "false",
                    })
                    .on("click", Msg.ChoseNewType({ type: name }))
                    .children(name),
                ),
              ),
          ),
        ),
    ],
    footer: [
      Button(h, { onPress: Msg.SetNew({ open: false }), disabled: model.busy }).children("Cancel"),
      Button(h, { variant: "primary", loading: model.busy, onPress: Msg.SubmittedNew() }).children(
        "Create",
      ),
    ],
  });

const fileDialog = (h: H, model: Model) => {
  const item = model.items.find((entry) => entry.id === model.fileFor);
  return PbDialog(h, {
    key: "file",
    open: item !== undefined,
    title: "File in folder",
    description:
      item === undefined
        ? undefined
        : `Choose a folder for “${titleText(item)}”. Leave it empty to take it out of its folder.`,
    onOpenChange: (open) => (open ? undefined : Msg.SetFile({ id: model.fileFor, open: false })),
    children: [
      h.form
        .class("pb-g-form")
        .on("submit", Msg.SubmittedFile(), { preventDefault: true })
        .children(
          h.label.class("pb-g-field").children(
            "Folder",
            Input(h, {
              value: model.fileName,
              label: "Folder",
              placeholder: "No folder",
              onUpdate: (value) => Msg.EditedFolder({ value }),
            }),
          ),
          folderCounts(model.items).length === 0
            ? undefined
            : h.div
                .class("pb-g-chips")
                .attr("role", "group")
                .attr("aria-label", "Existing folders")
                .children(
                  folderCounts(model.items).map(({ name }) =>
                    h.button
                      .key(`pick:${name}`)
                      .class("pb-g-chip")
                      .attrs({
                        type: "button",
                        "aria-pressed": cleanFolder(model.fileName) === name ? "true" : "false",
                      })
                      .on("click", Msg.EditedFolder({ value: name }))
                      .children(name),
                  ),
                ),
          h.p.class("pb-g-hint").children(`“${ARCHIVE_FOLDER}” is the archive.`),
        ),
    ],
    footer: [
      Button(h, { onPress: Msg.SetFile({ id: model.fileFor, open: false }) }).children("Cancel"),
      Button(h, { variant: "primary", onPress: Msg.SubmittedFile() }).children("Save"),
    ],
  });
};

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

export const Gallery = Html.component({
  name: "Gallery",
  props: GalleryProps,
  model: Model,
  message: Msg,
})
  .make({
    init: ($) => $.set(initialModel($.props)),
    update: {
      Ignored: ($) => $.model,
      SetSidebar: ($, { open }) => $.evolve({ sidebar: open }),
      ChoseScope: ($, { scope, folder }) =>
        $.evolve({ scope, folder, type: "all", shown: PAGE_SIZE, sidebar: false }),
      ChoseType: ($, { type }) => $.evolve({ type, shown: PAGE_SIZE, sidebar: false }),
      ChoseLibraryType: ($, { type }) =>
        $.evolve({ type, scope: "all", folder: "", shown: PAGE_SIZE, sidebar: false }),
      EditedQuery: ($, { value }) => $.evolve({ query: value, shown: PAGE_SIZE }),
      FocusedSearch: ($) => $.run(FocusSearch.make({})),
      ChoseLayout: ($, { layout }) => $.evolve({ layout }),
      ShowedMore: ($) => $.evolve({ shown: $.model.shown + PAGE_SIZE }),
      ToggledGroup: ($, { group }) =>
        group === "types"
          ? $.evolve({ typesOpen: !$.model.typesOpen })
          : $.evolve({ foldersOpen: !$.model.foldersOpen }),
      ToggledFolder: ($, { name }) =>
        $.evolve({
          openFolders: $.model.openFolders.includes(name)
            ? $.model.openFolders.filter((entry) => entry !== name)
            : [...$.model.openFolders, name],
        }),
      ChoseTheme: ($, { theme }) =>
        $.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.csrf })),
      SetNew: ($, { open }) =>
        $.props.writable
          ? $.evolve({ newOpen: open, newTitle: open ? $.model.newTitle : "", notice: "" })
          : $.model,
      EditedNewTitle: ($, { value }) => $.evolve({ newTitle: value }),
      ChoseNewType: ($, { type }) => $.evolve({ newType: type }),
      SubmittedNew: ($) =>
        $.model.busy || !$.props.writable
          ? $.model
          : $.evolve({ busy: true, notice: "" }).run(
              CreateArtifact.make({
                csrf: $.props.csrf,
                title: $.model.newTitle.trim(),
                type: $.model.newType,
              }),
            ),
      FinishedNew: ($, { ok, href, message }) =>
        ok
          ? $.evolve({ busy: false, newOpen: false, newTitle: "" }).run(Go.make({ href }))
          : $.evolve({ busy: false, newOpen: false, notice: message }),
      SetMenu: ($, { id, open }) =>
        $.evolve({ menu: open ? id : $.model.menu === id ? "" : $.model.menu }),
      PickedMenu: ($, { id, value }) => {
        if (value === "file") return $.evolve({ ...fileTarget($, id), menu: "" });
        if (value === "archive") return refile($, id, ARCHIVE_FOLDER);
        if (value === "restore") return refile($, id, null);
        return $.evolve({ menu: "" });
      },
      SetFile: ($, { id, open }) =>
        open
          ? $.evolve({ ...fileTarget($, id), menu: "" })
          : $.evolve({ fileFor: "", fileName: "" }),
      EditedFolder: ($, { value }) => $.evolve({ fileName: value }),
      SubmittedFile: ($) => {
        const name = cleanFolder($.model.fileName);
        return refile($, $.model.fileFor, name === "" ? null : name);
      },
      FinishedPatch: ($, { id, ok, previous, message }) =>
        ok
          ? $.model
          : $.evolve({ items: withFolder($.model.items, id, previous), notice: message }),
      DismissedNotice: ($) => $.evolve({ notice: "" }),
    },
    view: (h, model) => {
      const prefix = pathPrefix(h.props.baseUrl);
      return h.div.class("pb-g-shell").children(
        sidebar(h, model, prefix),
        model.sidebar &&
          h.button
            .key("scrim")
            .class("pb-g-scrim")
            .attrs({ type: "button", "aria-label": "Close library", tabindex: "-1" })
            .on("click", Msg.SetSidebar({ open: false })),
        h.main.class("pb-g-main").children(
          toolbar(h, model),
          typeTabs(h, model),
          attention(h, model, prefix),
          model.notice !== "" &&
            h.div
              .class("pb-g-notice")
              .attr("role", "alert")
              .children(
                h.span.children(model.notice),
                IconButton(h, {
                  icon: "x",
                  label: "Dismiss",
                  size: "sm",
                  onPress: Msg.DismissedNotice(),
                }),
              ),
          h.div.class("pb-g-content").children(results(h, model, prefix)),
        ),
        h.props.writable && newDialog(h, model),
        h.props.writable && fileDialog(h, model),
      );
    },
    subscriptions: ({ model }) => [
      HtmlSubscription.keySequences([
        ...(model.newOpen || model.fileFor !== ""
          ? []
          : [{ key: "/", message: Msg.FocusedSearch() }]),
        ...(model.sidebar && !model.newOpen && model.fileFor === ""
          ? [{ key: "Escape", message: Msg.SetSidebar({ open: false }) }]
          : []),
      ]),
    ],
  })
  .pipe(Component.provide(GalleryCommands));

/** The model fields that open the file dialog for `id`: it starts on the artifact's folder. */
function fileTarget($: U, id: string) {
  const item = $.model.items.find((entry) => entry.id === id);
  return {
    fileFor: item === undefined ? "" : id,
    fileName: item === undefined || isArchived(item) ? "" : (item.folder ?? ""),
  };
}
