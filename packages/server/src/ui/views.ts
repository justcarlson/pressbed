/**
 * The management app's views: plain functions of `h`, the page chrome and the model. The app wires
 * them to messages in `app.ts`; the static pages reuse the same pieces without a model.
 */
import type { Html } from "effect/ui/html";
import { Combobox, FileDrop } from "effect/ui/kit";
import {
  AppShell,
  Avatar,
  Badge,
  type BreadcrumbItem,
  Button,
  EmptyState,
  Icon,
  IconButton,
  LinkButton,
  type IconName,
  Kbd,
  PbCheckbox,
  PbDialog,
  PbMenu,
  type PbMenuItem,
  PbPopover,
} from "../design-system/index.ts";
import { stateItems } from "./detail.ts";
import { type Model, Msg } from "./messages.ts";
import {
  type ActivateData,
  cardHref,
  type Chrome,
  type DashboardData,
  type Draft,
  dashPath,
  draftPath,
  exactBytes,
  exactTime,
  GROUP_LABELS,
  GROUPS,
  groupDrafts,
  humanSize,
  isProcessing,
  type KeyRow,
  type Layout,
  LAYOUT_LABELS,
  mediaPill,
  NAV_HREFS,
  NAV_LABELS,
  NAVS,
  openUrlOf,
  pageCountOf,
  pageOf,
  pageSizeOf,
  pathPrefix,
  queryOf,
  relativeAge,
  roleName,
  SORT_LABELS,
  SORTS,
  type SnippetPart,
  snippetParts,
  TAB_VIEWS,
  THEME_LABELS,
  type Theme,
  VIEW_LABELS,
  type ViewName,
  workspaceLabel,
} from "./model.ts";
import { alertOf } from "./share.ts";
import { hasActiveFilter, type PaletteItem, paletteItems } from "./state.ts";

type H = Html.H<Msg>;

const THEMES: ReadonlyArray<Theme> = ["system", "light", "dark"];

const aria = (value: boolean): "true" | "false" => (value ? "true" : "false");

export const csrfInput = (h: H, csrf: string) =>
  h.input.attrs({ type: "hidden", name: "csrf", value: csrf });

// ---------------------------------------------------------------------------------------------
// Shell and account menu
// ---------------------------------------------------------------------------------------------

const roleLabel = (chrome: Chrome): string =>
  chrome.role === "" ? "Signed in" : roleName(chrome.role);

export const accountMenu = (h: H, chrome: Chrome, model: Model) => {
  const name = chrome.account === "" ? "Account" : chrome.account;
  return PbPopover(h, {
    key: "account",
    open: model.account,
    trigger: name,
    triggerLabel: "Account menu",
    triggerClass: "pb-account-trigger",
    triggerContent: [
      Avatar(h, { name }),
      h.span.class("pb-account-label").children(name),
      Icon(h, "chevronDown", { size: 14 }),
    ],
    popupClass: "pb-account-panel",
    align: "end",
    stayOnAxis: true,
    onOpenChange: (open) => Msg.SetAccount({ open }),
    children: [
      h.div
        .class("pb-account-who")
        .children(h.strong.children(name), h.span.children(roleLabel(chrome))),
      h.div.class("pb-account-section").children(
        h.span.class("pb-account-heading").children("Theme"),
        h.div
          .class("pb-segmented")
          .attrs({ role: "group", "aria-label": "Theme" })
          .children(
            THEMES.map((theme) =>
              Button(h, { size: "sm", onPress: Msg.ChoseTheme({ theme }) })
                .attrs({ "aria-pressed": aria(model.theme === theme), "data-theme-option": theme })
                .children(THEME_LABELS[theme]),
            ),
          ),
      ),
      h.div
        .class("pb-account-section")
        .children(
          h.span.class("pb-account-heading").children("Workspace"),
          h.span
            .class("pb-muted")
            .children(
              chrome.workspaces.length === 0
                ? "No workspace yet"
                : chrome.workspaces.map(workspaceLabel).join(", "),
            ),
        ),
      h.div.class("pb-account-section").children(
        h.a
          .class("pb-link-row")
          .attr("data-size", "md")
          .attr("href", `${pathPrefix(chrome.baseUrl)}/cli/auth`)
          .children(Icon(h, "key"), "API keys"),
        chrome.csrf === ""
          ? undefined
          : h.form
              .class("pb-signout-form")
              .attrs({
                id: "pb-signout",
                method: "post",
                action: `${pathPrefix(chrome.baseUrl)}/auth/sign-out`,
              })
              .children(
                csrfInput(h, chrome.csrf),
                h.button
                  .class("pb-link-row")
                  .attrs({ "data-size": "md", type: "submit" })
                  .children(Icon(h, "logOut"), "Sign out"),
              ),
      ),
    ],
  });
};

/**
 * A link's click handler that answers only a plain primary click. Ctrl, Cmd, Shift, Alt and the
 * middle button keep the browser's own behavior, such as a new tab, because it never gets
 * `preventDefault`: the handler returns no message for them.
 */
export const plainClick =
  <M>(message: M) =>
  (click: { readonly button: number } & Modifiers): M | undefined =>
    click.button === 0 && !click.meta && !click.ctrl && !click.shift && !click.alt
      ? message
      : undefined;

interface Modifiers {
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

// Both glyphs render; CSS shows one from `data-theme` or the system scheme, so a server render in
// system mode never guesses the viewer's scheme.
const themeToggle = (h: H) =>
  Button(h, { variant: "ghost", onPress: Msg.ToggledTheme() })
    .class("pb-icon-button pb-theme-toggle pb-header-icon")
    .attrs({ "aria-label": "Toggle theme", title: "Toggle theme", "data-theme-toggle": "" })
    .children(
      Icon(h, "sun", { size: 16 }).class("pb-theme-icon-sun"),
      Icon(h, "moon", { size: 16 }).class("pb-theme-icon-moon"),
    );

export const shell = <C extends ReadonlyArray<unknown>>(
  h: H,
  chrome: Chrome,
  model: Model,
  crumb: string | ReadonlyArray<BreadcrumbItem>,
  // The body: any children `h` accepts.
  children: C,
) =>
  AppShell(h, {
    // Top-level pages carry a string crumb: the section links in the header name the page.
    // Drill-down pages carry a trail, drawn in flow above the page body.
    breadcrumb:
      typeof crumb === "string"
        ? []
        : [{ label: chrome.siteTitle, href: `${pathPrefix(chrome.baseUrl)}/dashboard` }, ...crumb],
    homeHref: `${pathPrefix(chrome.baseUrl)}/dashboard`,
    onCommand: Msg.OpenedPalette(),
    account: [themeToggle(h), accountMenu(h, chrome, model)],
    subnav: NAVS.map((nav) => ({
      label: NAV_LABELS[nav],
      href: `${pathPrefix(chrome.baseUrl)}${NAV_HREFS[nav]}`,
      current: chrome.nav === nav,
    })),
    children: children as never,
  });

// ---------------------------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------------------------

const choice = (h: H, label: string, pressed: boolean, message: Msg, count?: number) =>
  Button(h, { size: "sm", onPress: message })
    .class("pb-choice")
    .attr("aria-pressed", aria(pressed))
    .children(
      pressed ? Icon(h, "check", { size: 12 }) : undefined,
      label,
      count === undefined ? undefined : h.span.class("pb-muted pb-tabular").children(String(count)),
    );

const field = (h: H, label: string, body: ReadonlyArray<unknown>) =>
  h.div.class("pb-field").children(h.span.class("pb-field-label").children(label), body as never);

/** A field of one full-width segmented row: each choice takes an equal share. */
const segmented = (h: H, label: string, children: ReadonlyArray<unknown>) =>
  field(h, label, [
    h.div
      .class("pb-segmented")
      .attrs({ role: "group", "aria-label": label })
      .children(children as never),
  ]);

/** A filter field of choice chips, or `empty` when there is nothing to choose. */
const choiceField = (h: H, label: string, empty: string, chips: ReadonlyArray<unknown>) =>
  field(h, label, [
    chips.length === 0
      ? h.span.class("pb-muted").children(empty)
      : h.div.class("pb-choice-row").children(chips as never),
  ]);

/** Every tag with its count, and one press to filter by it. */
const tagList = (h: H, data: DashboardData) =>
  h.ul
    .class("pb-tag-menu")
    .attr("aria-label", "Tags")
    .children(
      [
        { name: "", label: "All tags", count: undefined },
        ...data.tags.slice(0, 50).map((tag) => ({
          name: tag.name,
          label: tag.name,
          count: tag.count,
        })),
      ].map((entry) =>
        h.li.key(entry.name === "" ? "all" : entry.name).children(
          h.button
            .class("pb-tag-menu-item")
            .attrs({ type: "button", "aria-pressed": aria(data.tag === entry.name) })
            .on("click", Msg.ChoseTag({ tag: entry.name }))
            .children(
              data.tag === entry.name
                ? Icon(h, "check", { size: 12 })
                : h.span.class("pb-tag-menu-gap"),
              h.span.class("pb-tag-menu-name").children(entry.label),
              entry.count === undefined
                ? undefined
                : h.span.class("pb-muted pb-tabular").children(String(entry.count)),
            ),
        ),
      ),
    );

const filterPanel = (h: H, data: DashboardData) => [
  field(h, "Tags", [
    data.tags.length === 0 ? h.span.class("pb-muted").children("No tags yet") : tagList(h, data),
  ]),
  choiceField(
    h,
    "Repository",
    "No repositories yet",
    data.repos.slice(0, 30).map((repo) => {
      const on = data.repo === repo.name;
      return choice(
        h,
        `${repo.name} · ${repo.count}`,
        on,
        Msg.ChoseRepo({ repo: on ? "" : repo.name }),
      );
    }),
  ),
];

const displayPanel = (h: H, data: DashboardData) => [
  segmented(
    h,
    "Sort",
    SORTS.filter((sort) => sort !== "relevance" || data.q !== "").map((sort) =>
      choice(h, SORT_LABELS[sort], data.sort === sort, Msg.ChoseSort({ sort })),
    ),
  ),
  segmented(h, "Direction", [
    choice(h, "Asc", data.direction === "asc", Msg.ChoseDirection({ direction: "asc" })),
    choice(h, "Desc", data.direction === "desc", Msg.ChoseDirection({ direction: "desc" })),
  ]),
  segmented(
    h,
    "Group",
    GROUPS.map((group) =>
      choice(h, GROUP_LABELS[group], data.group === group, Msg.ChoseGroup({ group })),
    ),
  ),
];

/**
 * A link to `view`. A plain click switches the view in place, and a pointer or the keyboard on it
 * fetches that view ahead of the click.
 */
const viewLink = (h: H, data: DashboardData, prefix: string, view: ViewName, cls: string) =>
  h.a
    .class(cls)
    .attr("href", dashPath({ ...queryOf(data), view, page: 1 }, "page", prefix))
    .on("click", plainClick(Msg.ChoseView({ view })), { preventDefault: true })
    .on("pointerenter", Msg.PrefetchView({ view }))
    .on("focus", Msg.PrefetchView({ view }));

const viewTabs = (h: H, data: DashboardData, prefix: string) =>
  h.nav
    .class("pb-view-tabs")
    .attr("aria-label", "Views")
    .children(
      // A view that is open but has no tab (Living) still shows, as the last tab.
      [...TAB_VIEWS, ...(TAB_VIEWS.includes(data.view) ? [] : [data.view])].map((view: ViewName) =>
        viewLink(h, data, prefix, view, "pb-view-tab")
          .key(view)
          .attrs({ "aria-current": data.view === view ? "page" : undefined })
          .children(
            // The star stands for Favorites; its word turns screen-reader-only when the row is tight.
            view === "favorites" ? Icon(h, "starFilled", { size: 14 }) : undefined,
            h.span
              .class(view === "favorites" ? "pb-view-tab-label" : undefined)
              .children(VIEW_LABELS[view]),
            h.span.class("pb-tabular").children(String(data.counts[view])),
          ),
      ),
    );

const searchBox = (h: H, model: Model, prefix: string) =>
  h.form
    .class("pb-search")
    .attrs({ method: "get", action: `${prefix}/dashboard`, role: "search" })
    .on("submit", Msg.SubmittedSearch(), { preventDefault: true })
    .children(
      Icon(h, "search", { size: 14 }),
      model.data.view === "active"
        ? undefined
        : h.input.attrs({ type: "hidden", name: "view", value: model.data.view }),
      h.input
        .class("pb-input")
        .attrs({
          id: "pb-search",
          type: "search",
          name: "q",
          placeholder: "Search drafts",
          "aria-label": "Search drafts",
          "aria-keyshortcuts": "/",
          autocomplete: "off",
        })
        .value(model.search)
        .on("input", ({ value }) => Msg.EditedSearch({ value })),
      Kbd(h).attr("aria-hidden", "true").children("/"),
    );

/** The filters in force: a tag and a repository each count one. */
const activeFilterCount = (data: DashboardData): number =>
  (data.repo === "" ? 0 : 1) + (data.tag === "" ? 0 : 1);

const TOOLBAR_POPUP = { align: "end", stayOnAxis: true, belowHeader: true } as const;

/** One button that cycles the layout. It is named, and drawn, for the layout a press opens: "List" in grid, "Grid" in list. */
const layoutCycle = (h: H, model: Model) => {
  const next: Layout = model.layout === "grid" ? "list" : "grid";
  return Button(h, { size: "sm", onPress: Msg.ChoseLayout({ layout: next }) })
    .attrs({
      "data-action": "layout",
      "aria-label": LAYOUT_LABELS[next],
      title: LAYOUT_LABELS[next],
    })
    .children(Icon(h, next, { size: 14 }));
};

const uploadButton = (h: H) =>
  Button(h, { variant: "primary", size: "sm", onPress: Msg.SetUpload({ open: true }) })
    .attrs({ "data-action": "upload", "aria-label": "Upload" })
    .children(Icon(h, "upload", { size: 14 }), h.span.class("pb-btn-label").children("Upload"));

/** Search, Filter, Display, the layout cycle and Upload: one row. */
const toolbar = (h: H, chrome: Chrome, model: Model) => {
  const data = model.data;
  const filters = activeFilterCount(data);
  return h.div.class("pb-toolbar").children(
    viewTabs(h, data, pathPrefix(chrome.baseUrl)),
    h.div.class("pb-toolbar-right").children(
      searchBox(h, model, pathPrefix(chrome.baseUrl)),
      PbPopover(h, {
        key: "filter",
        open: model.filter,
        trigger: "Filter",
        triggerContent: [
          Icon(h, "filter", { size: 14 }),
          h.span.class("pb-btn-label").children("Filter"),
          filters === 0 ? undefined : h.span.class("pb-tabular").children(String(filters)),
        ],
        popupClass: "pb-filter-panel",
        ...TOOLBAR_POPUP,
        onOpenChange: (open) => Msg.SetFilter({ open }),
        children: filterPanel(h, data),
      }),
      PbPopover(h, {
        key: "display",
        open: model.display,
        trigger: "Display",
        triggerContent: [
          Icon(h, "sliders", { size: 14 }),
          h.span.class("pb-btn-label").children("Display"),
        ],
        popupClass: "pb-display-panel",
        ...TOOLBAR_POPUP,
        onOpenChange: (open) => Msg.SetDisplay({ open }),
        children: displayPanel(h, data),
      }),
      data.view === "deleted" ? undefined : layoutCycle(h, model),
      chrome.canPublish ? uploadButton(h) : undefined,
    ),
  );
};

const chips = (h: H, data: DashboardData) => {
  const entries: Array<{ readonly label: string; readonly clear: Msg }> = [
    ...(data.tag === "" ? [] : [{ label: `Tag: ${data.tag}`, clear: Msg.ChoseTag({ tag: "" }) }]),
    ...(data.repo === ""
      ? []
      : [{ label: `Repo: ${data.repo}`, clear: Msg.ChoseRepo({ repo: "" }) }]),
  ];
  return entries.length === 0
    ? undefined
    : h.div.class("pb-chips").children(
        entries.map((entry) =>
          h.span
            .key(entry.label)
            .class("pb-chip")
            .children(
              entry.label,
              h.button
                .attrs({ type: "button", "aria-label": `Remove ${entry.label}` })
                .on("click", entry.clear)
                .children(Icon(h, "x", { size: 12 })),
            ),
        ),
      );
};

const starButton = (h: H, draft: Draft) =>
  h.button
    .class("pb-star")
    .attrs({
      type: "button",
      "aria-pressed": aria(draft.favorite),
      "aria-label": `${draft.favorite ? "Unstar" : "Star"} ${draft.title}`,
    })
    .on("click", Msg.ToggledStar({ id: draft.draftId }))
    .children(Icon(h, draft.favorite ? "starFilled" : "star", { size: 16 }));

const accessIcon = (visibility: string): IconName =>
  visibility === "workspace" ? "users" : visibility === "private" ? "lock" : "globe";

const accessLabel = (visibility: string): string =>
  visibility === "" ? "" : visibility.charAt(0).toUpperCase() + visibility.slice(1);

/** The access cell: a quiet word for the default link access, an icon and a word otherwise. */
const accessNode = (h: H, visibility: string) =>
  visibility === "link"
    ? h.span.class("pb-access-link").attr("title", "Anyone with the link").children("Link")
    : h.span
        .attrs({ title: accessLabel(visibility) })
        .class("pb-access")
        .children(
          Icon(h, accessIcon(visibility), { size: 14 }),
          h.span.class("pb-access-text").children(accessLabel(visibility)),
        );

const rowMenuItems = (draft: Draft, view: ViewName): ReadonlyArray<PbMenuItem> => [
  { value: "open", label: "Open", icon: "externalLink" },
  { value: "share", label: "Share", icon: "users" },
  { value: "details", label: "Details", icon: "eye" },
  { value: "copy", label: "Copy link", icon: "copy" },
  ...stateItems(view === "archived" || draft.archived, draft.disabled),
  // A page draft is deleted from its own page. A file, media or site goes to the trash from here.
  ...(draft.kind === "doc"
    ? []
    : [{ value: "trash", label: "Move to trash", icon: "trash", destructive: true } as const]),
];

const KIND_ICONS: Readonly<Record<string, IconName>> = {
  doc: "fileText",
  file: "file",
  media: "film",
  site: "globe",
};

/** The icon that stands for a draft when it has no picture: by MIME type first, then by kind. */
const kindIcon = (draft: Draft): IconName =>
  draft.mimeType.startsWith("video/")
    ? "film"
    : draft.mimeType.startsWith("audio/")
      ? "music"
      : draft.mimeType.startsWith("image/")
        ? "image"
        : draft.mimeType === "application/zip"
          ? "package"
          : (KIND_ICONS[draft.kind] ?? "file");

/** `agent@host · 3d ago`, or just the age when no agent published it. */
const provenanceLine = (draft: Draft, now: number): string => {
  const age = relativeAge(draft.updatedAt, now);
  const when = age === "now" ? "just now" : /^\d/u.test(age) ? `${age} ago` : age;
  return [draft.provenance, when].filter((part) => part !== "").join(" · ");
};

/** Restore and a two-step Delete forever, for a draft in the Deleted view. */
const deletedActions = (h: H, model: Model, draft: Draft) => {
  const id = draft.draftId;
  return [
    Button(h, { size: "sm", onPress: Msg.RestoredDraft({ id }) })
      .attr("data-row-action", "restore")
      .children(Icon(h, "refresh", { size: 14 }), "Restore"),
    ...(model.purgeConfirm === id
      ? [
          Button(h, { size: "sm", variant: "destructive", onPress: Msg.ConfirmedPurge({ id }) })
            .attr("data-row-action", "purge-confirm")
            .children("Delete forever?"),
          Button(h, { size: "sm", variant: "ghost", onPress: Msg.CancelledPurge() }).children(
            "Cancel",
          ),
        ]
      : [
          Button(h, { size: "sm", variant: "ghost", onPress: Msg.AskedPurge({ id }) })
            .attr("data-row-action", "purge")
            .children(Icon(h, "trash", { size: 14 }), "Delete forever"),
        ]),
  ];
};

/** Text parts as keyed nodes: a marked part is a `<mark>`, the rest are spans. */
const markedNodes = (h: H, parts: ReadonlyArray<SnippetPart>) =>
  parts.map((part, index) =>
    part.mark
      ? h.mark.key(`m${index}`).children(part.text)
      : h.span.key(`t${index}`).children(part.text),
  );

const descriptionNodes = (h: H, draft: Draft) => {
  const parts = snippetParts(draft.snippet);
  if (parts.length > 0) return markedNodes(h, parts);
  return draft.description === "" ? [] : [draft.description];
};

const draftRow = (h: H, model: Model, now: number, prefix: string, draft: Draft) => {
  const id = draft.draftId;
  const shared = model.data.view === "shared";
  const selected = model.selected.includes(id);
  const openUrl = openUrlOf(draft, prefix);
  const tags = draft.tags;
  const hasThumb = draft.imageUrl !== "" && !model.brokenImages.includes(id);
  return h.article
    .key(id)
    .class("pb-row")
    .attrs({
      "data-draft-row": "",
      "data-draft-id": id,
      "data-kind": draft.kind,
      "data-cursor": model.cursor === id ? "" : undefined,
      "data-menu-open": model.rowMenu === id ? "" : undefined,
      "data-selected": selected ? "" : undefined,
      "data-archived": draft.archived ? "" : undefined,
      "data-disabled": draft.disabled ? "" : undefined,
    })
    .children(
      shared
        ? h.span.class("pb-row-select")
        : h.div.class("pb-row-select").children(
            PbCheckbox(h, {
              key: `select:${id}`,
              checked: selected,
              label: `Select ${draft.title}`,
              hideLabel: true,
              onCheckedChange: (checked) => Msg.ToggledSelect({ id, checked }),
            }),
          ),
      shared ? h.span.class("pb-star-slot") : starButton(h, draft),
      h.div.class("pb-row-main").children(
        h.a
          .class("pb-row-title")
          .attrs({
            href: shared ? openUrl : cardHref(draft, prefix),
            rel: shared ? "noopener" : undefined,
            "data-col": "title",
          })
          .children(
            // The card's own image, small, is the row's icon: the layout flips without a second
            // fetch of the picture. Without it, a non-doc row shows its kind icon.
            !hasThumb && draft.kind !== "doc"
              ? Icon(h, kindIcon(draft), { size: 14 }).class("pb-row-kind")
              : undefined,
            hasThumb
              ? h.img
                  .class("pb-row-thumb")
                  .attrs({
                    src: draft.imageUrl,
                    alt: "",
                    width: "36",
                    height: "24",
                    loading: "lazy",
                    decoding: "async",
                    referrerpolicy: "no-referrer",
                  })
                  .on("error", Msg.ImageFailed({ draftId: id }))
              : undefined,
            draft.title,
          ),
        // On a narrow phone the badge sits beside the title, so the tags keep the whole second line.
        draft.disabled
          ? Badge(h, { tone: "warning" }).attr("data-row-disabled", "").children("Disabled")
          : undefined,
        h.span.class("pb-row-desc").children(descriptionNodes(h, draft)),
      ),
      h.div.class("pb-row-meta").children(
        tags.length === 0
          ? undefined
          : h.div
              .class("pb-row-tags")
              .children(
                h.span.class("pb-tag").children(tags[0]),
                tags[1] === undefined
                  ? undefined
                  : h.span.class("pb-tag pb-tag-2").children(tags[1]),
                tags.length > 2
                  ? h.span.class("pb-tag pb-more-d").children(`+${tags.length - 2}`)
                  : undefined,
                tags.length > 1
                  ? h.span.class("pb-tag pb-more-n").children(`+${tags.length - 1}`)
                  : undefined,
              ),
        h.div
          .class("pb-row-access")
          .children(
            draft.disabled
              ? Badge(h, { tone: "warning" }).children("Disabled")
              : draft.visibility === "" || draft.visibility === "private"
                ? undefined
                : accessNode(h, draft.visibility),
          ),
        draft.kind === "doc"
          ? h.span
              .class("pb-row-version")
              .attr("data-col", "version")
              .children(`v${Math.max(draft.versionCount, 1)}`)
          : h.span
              .class("pb-row-version pb-tabular")
              .attrs({ "data-col": "version", title: exactBytes(draft.sizeBytes) })
              .children(humanSize(draft.sizeBytes)),
        h.span
          .class("pb-row-age")
          .attrs({ title: exactTime(draft.updatedAt), "data-col": "age" })
          .children(relativeAge(draft.updatedAt, now)),
      ),
      h.div.class("pb-row-actions").children(
        shared
          ? LinkButton(h, { size: "sm", href: openUrl })
              .attrs({ rel: "noopener", "data-row-action": "open" })
              .children("Open")
          : [
              LinkButton(h, {
                size: "sm",
                href: `${draftPath(id, prefix)}/share?return=${encodeURIComponent(dashPath(queryOf(model.data)))}`,
              })
                .attr("data-row-action", "share")
                .children("Share"),
              PbMenu(h, {
                key: `menu:${id}`,
                open: model.rowMenu === id,
                label: `More actions for ${draft.title}`,
                icon: "moreHorizontal",
                triggerAttrs: { "data-row-action": "more" },
                items: rowMenuItems(draft, model.data.view),
                onOpenChange: (open) => Msg.SetRowMenu({ id, open }),
                onPick: (value) => Msg.PickedRowMenu({ id, value }),
              }),
            ],
      ),
    );
};

/** The 16:9 picture area of a card: a zip tree, an image, a page snippet, or a plain icon. */
const cardMedia = (h: H, draft: Draft, deleted: boolean, broken: boolean) => {
  // A trashed draft is not in the pipeline's way: no live "Processing" badge on it.
  const processing = !deleted && isProcessing(draft.pipelineStatus);
  const pill = mediaPill(draft);
  const isVideo = draft.mimeType.startsWith("video/");
  // An image that failed to load gives way to the text or icon below.
  const showImage = draft.imageUrl !== "" && !broken;
  const body =
    draft.zipNames.length > 0
      ? h.div
          .class("pb-card-tree")
          .attr("aria-hidden", "true")
          .children(
            draft.zipNames
              .slice(0, 7)
              .map((name, index) =>
                h.span.key(`z${index}`).class("pb-card-tree-row").children(name),
              ),
            draft.zipTotal > 7
              ? h.span
                  .class("pb-card-tree-row pb-card-tree-more")
                  .children(`+${draft.zipTotal - 7} more`)
              : undefined,
          )
      : showImage
        ? h.img
            .class("pb-card-img")
            .attrs({
              src: draft.imageUrl,
              alt: "",
              loading: "lazy",
              decoding: "async",
              referrerpolicy: "no-referrer",
              width: draft.imageWidth === null ? undefined : String(draft.imageWidth),
              height: draft.imageHeight === null ? undefined : String(draft.imageHeight),
            })
            .on("error", Msg.ImageFailed({ draftId: draft.draftId }))
        : draft.kind === "doc"
          ? h.p.class("pb-card-snippet").children(descriptionNodes(h, draft))
          : h.div.class("pb-card-icon").children(Icon(h, kindIcon(draft), { size: 32 }));
  return h.div
    .class("pb-card-media")
    .attrs({ "data-has-image": showImage ? "" : undefined })
    .children(
      body,
      isVideo && showImage
        ? h.span.class("pb-card-play").children(Icon(h, "play", { size: 20 }))
        : undefined,
      pill === "" ? undefined : h.span.class("pb-card-pill pb-tabular").children(pill),
      processing
        ? h.span
            .class("pb-card-processing")
            .attr("role", "status")
            .children(h.span.class("pb-spinner").attr("aria-hidden", "true"), "Processing")
        : undefined,
    );
};

const draftCard = (h: H, model: Model, now: number, prefix: string, draft: Draft) => {
  const id = draft.draftId;
  const shared = model.data.view === "shared";
  const deleted = model.data.view === "deleted";
  const selected = model.selected.includes(id);
  const openUrl = openUrlOf(draft, prefix);
  const href = shared ? openUrl : cardHref(draft, prefix);
  const tags = draft.tags;
  return h.article
    .key(id)
    .class("pb-tile")
    .attrs({
      "data-draft-row": "",
      "data-draft-card": "",
      "data-draft-id": id,
      "data-kind": draft.kind,
      "data-cursor": model.cursor === id ? "" : undefined,
      "data-menu-open": model.rowMenu === id ? "" : undefined,
      "data-selected": selected ? "" : undefined,
      "data-archived": draft.archived ? "" : undefined,
      "data-disabled": draft.disabled ? "" : undefined,
    })
    .children(
      h.a
        .class("pb-tile-link")
        .attrs({
          href,
          rel: shared ? "noopener" : undefined,
          "aria-label": `Open ${draft.title}`,
          tabindex: "-1",
        })
        .children(cardMedia(h, draft, deleted, model.brokenImages.includes(id))),
      shared || deleted
        ? undefined
        : h.div.class("pb-tile-select").children(
            PbCheckbox(h, {
              key: `select:${id}`,
              checked: selected,
              label: `Select ${draft.title}`,
              hideLabel: true,
              onCheckedChange: (checked) => Msg.ToggledSelect({ id, checked }),
            }),
          ),
      h.div.class("pb-tile-body").children(
        h.div.class("pb-tile-head").children(
          h.a
            .class("pb-tile-title")
            .attrs({ href, rel: shared ? "noopener" : undefined, "data-col": "title" })
            .children(draft.title),
          shared || deleted ? undefined : starButton(h, draft),
        ),
        h.div
          .class("pb-tile-sub")
          .children(
            h.span
              .class("pb-tile-prov")
              .attr("title", exactTime(draft.updatedAt))
              .children(provenanceLine(draft, now)),
            draft.kind === "doc"
              ? undefined
              : h.span
                  .class("pb-tile-size pb-tabular")
                  .attr("title", exactBytes(draft.sizeBytes))
                  .children(humanSize(draft.sizeBytes)),
          ),
        h.div.class("pb-tile-foot").children(
          h.div.class("pb-tile-tags").children(
            draft.disabled ? Badge(h, { tone: "warning" }).children("Disabled") : undefined,
            // A trashed draft has no live link: its access label would only crowd the restore actions.
            deleted || draft.visibility === "" || draft.visibility === "private"
              ? undefined
              : accessNode(h, draft.visibility),
            tags.slice(0, 2).map((tag) => h.span.key(`t:${tag}`).class("pb-tag").children(tag)),
            tags.length > 2 ? h.span.class("pb-tag").children(`+${tags.length - 2}`) : undefined,
          ),
          h.div.class("pb-tile-actions").children(
            shared
              ? LinkButton(h, { size: "sm", href: openUrl })
                  .attrs({ rel: "noopener", "data-row-action": "open" })
                  .children("Open")
              : deleted
                ? deletedActions(h, model, draft)
                : PbMenu(h, {
                    key: `menu:${id}`,
                    open: model.rowMenu === id,
                    label: `More actions for ${draft.title}`,
                    icon: "moreHorizontal",
                    triggerAttrs: { "data-row-action": "more" },
                    items: rowMenuItems(draft, model.data.view),
                    onOpenChange: (open) => Msg.SetRowMenu({ id, open }),
                    onPick: (value) => Msg.PickedRowMenu({ id, value }),
                  }),
          ),
        ),
      ),
    );
};

/** The dashboard's upload modal: a drop zone, then one line per file with its state. */
const uploadDialog = (h: H, model: Model) => {
  const busy = model.uploads.some(
    (entry) => entry.state === "queued" || entry.state === "uploading",
  );
  return PbDialog(h, {
    key: "upload",
    open: model.uploadOpen,
    title: "Upload files",
    description: "Drop files here or choose them. Large files go in with pressbed put.",
    closeButton: true,
    popupClass: "pb-upload",
    onOpenChange: (open) => Msg.SetUpload({ open }),
    children: [
      alertOf(h, model.notice),
      FileDrop(h, {
        key: "upload-drop",
        props: { multiple: true },
        onEmit: {
          Picked: ({ files }) => Msg.PickedFiles({ files }),
          Rejected: ({ reason }) => Msg.RejectedFiles({ message: reason }),
        },
        view: (drop) =>
          drop
            .root(h.div.class("pb-dropzone"))
            .children(
              Icon(h, "upload", { size: 28 }),
              h.p.class("pb-dropzone-text").children("Drop files to upload"),
              drop
                .trigger(h.button.class("pb-button").attr("data-variant", "primary"))
                .attr("data-action", "choose-files")
                .children("Choose files"),
            ),
      }),
      model.uploads.length === 0
        ? undefined
        : h.ul
            .class("pb-upload-list")
            .attr("aria-label", "Uploads")
            .children(
              model.uploads.map((entry) =>
                h.li
                  .key(entry.id)
                  .class("pb-upload-row")
                  .attrs({ "data-state": entry.state })
                  .children(
                    h.span.class("pb-upload-name").attr("title", entry.name).children(entry.name),
                    h.span.class("pb-upload-size pb-tabular").children(humanSize(entry.size)),
                    h.span
                      .class("pb-upload-state")
                      .children(
                        entry.state === "queued"
                          ? "Queued"
                          : entry.state === "uploading"
                            ? "Uploading"
                            : entry.state === "done"
                              ? "Done"
                              : entry.message || "Failed",
                      ),
                  ),
              ),
            ),
    ],
    footer: [
      model.uploads.length > 0
        ? Button(h, { variant: "ghost", disabled: busy, onPress: Msg.ClearedUploads() }).children(
            "Clear list",
          )
        : undefined,
      Button(h, { variant: "primary", onPress: Msg.SetUpload({ open: false }) }).children("Done"),
    ],
  });
};

/** The live pipeline indicator: how many files are still being processed. */
const pipelineIndicator = (h: H, data: DashboardData) =>
  data.processing > 0
    ? h.span
        .class("pb-pipeline-live")
        .attrs({ role: "status", "data-pipeline-live": "" })
        .children(
          h.span.class("pb-spinner").attr("aria-hidden", "true"),
          `${data.processing} processing`,
        )
    : undefined;

/** The same terminal command the Connect page shows first: the default npx spec, then this server. */
const CONNECT_NPX_SPEC = "pressbed";
const shellWord = (text: string): string =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replace(/'/gu, `'"'"'`)}'`;
const connectCommand = (baseUrl: string): string =>
  `npx -y ${CONNECT_NPX_SPEC} connect ${shellWord(baseUrl.replace(/\/+$/u, ""))}`;

/** A new account: nothing in any view and no search or filter. The toolbar has nothing to act on. */
const noDraftsYet = (data: DashboardData): boolean =>
  !hasActiveFilter(data) && TAB_VIEWS.every((view) => data.counts[view] === 0);

const emptyState = (h: H, chrome: Chrome, data: DashboardData, model: Model) => {
  if (hasActiveFilter(data)) {
    return EmptyState(h, {
      icon: "search",
      title: "No drafts match",
      description: "Try a different search, or clear the filters.",
      actions: [Button(h, { onPress: Msg.ClearedFilters() }).children("Clear filters")],
    });
  }
  if (data.view === "shared") {
    return EmptyState(h, {
      icon: "users",
      title: "Nothing shared with you",
      description: "No one has shared a draft with you yet.",
    });
  }
  if (data.view === "active" && data.counts.active === 0 && chrome.canPublish) {
    return EmptyState(h, {
      icon: "terminal",
      title: "Connect to publish",
      description: "Connect your terminal or agent, then publish your first draft.",
      command: connectCommand(chrome.baseUrl),
      onCopyCommand: Msg.Copy({ key: "empty-connect", text: connectCommand(chrome.baseUrl) }),
      commandCopied: model.copied === "empty-connect",
      actions: [
        LinkButton(h, {
          variant: "primary",
          href: `${pathPrefix(chrome.baseUrl)}/connect`,
        }).children("Connect"),
        // With no toolbar (a new account) the page has no other Upload.
        noDraftsYet(data)
          ? Button(h, { onPress: Msg.SetUpload({ open: true }) })
              .attr("data-action", "upload")
              .children(Icon(h, "upload", { size: 16 }), "Upload")
          : undefined,
        LinkButton(h, { href: `${pathPrefix(chrome.baseUrl)}/connect#self-host` }).children(
          "Deploy your own",
        ),
        // Drafts others shared are one press away, so a quiet Active view never feels like a dead end.
        data.counts.shared > 0
          ? Button(h, { variant: "ghost", onPress: Msg.ChoseView({ view: "shared" }) }).children(
              "Shared",
              h.span.class("pb-btn-count pb-tabular").children(String(data.counts.shared)),
            )
          : undefined,
      ],
    });
  }
  if (data.view === "active" && data.counts.active === 0) {
    return EmptyState(h, {
      icon: "folder",
      title: "No drafts of your own",
      description: "Drafts that others share with you are in Shared.",
      actions: [
        Button(h, { onPress: Msg.ChoseView({ view: "shared" }) }).children(
          "Drafts shared with you",
        ),
      ],
    });
  }
  if (data.view === "deleted") {
    return EmptyState(h, {
      icon: "trash",
      title: "The trash is empty",
      description: "Files you move to the trash wait here until you restore or delete them.",
    });
  }
  if (data.view === "archived") {
    return EmptyState(h, {
      icon: "archive",
      title: "Nothing archived",
      description: "Archived drafts and files stay here, out of the other views.",
    });
  }
  if (data.view === "files" || data.view === "media" || data.view === "sites") {
    const noun = data.view === "files" ? "files" : data.view === "media" ? "media" : "sites";
    return EmptyState(h, {
      icon: data.view === "sites" ? "globe" : data.view === "media" ? "film" : "file",
      title: `No ${noun} yet`,
      description:
        data.view === "sites"
          ? "Publish a folder with pressbed site put."
          : "Upload one here, or send it with pressbed put.",
      actions:
        chrome.canPublish && data.view !== "sites"
          ? [
              Button(h, { variant: "primary", onPress: Msg.SetUpload({ open: true }) }).children(
                Icon(h, "upload", { size: 16 }),
                "Upload",
              ),
            ]
          : undefined,
    });
  }
  return EmptyState(h, {
    icon: "folder",
    title: `No ${VIEW_LABELS[data.view].toLowerCase()} drafts`,
  });
};

const bulkBar = (h: H, model: Model) => {
  const archived = model.data.view === "archived";
  return model.selected.length === 0
    ? undefined
    : h.div
        .class("pb-bulk")
        .attrs({ role: "region", "aria-label": "Bulk actions" })
        .children(
          h.span.class("pb-bulk-count").children(`${model.selected.length} selected`),
          Button(h, {
            size: "sm",
            onPress: (archived ? Msg.RequestedUnarchive : Msg.RequestedArchive)({
              ids: model.selected,
            }),
          }).children(Icon(h, "archive", { size: 14 }), archived ? "Unarchive" : "Archive"),
          Button(h, { size: "sm", variant: "ghost", onPress: Msg.ClearedSelection() }).children(
            "Clear selection",
          ),
        );
};

const count = (value: number): string => value.toLocaleString("en-US");

/** The page numbers to show: the first, the last and the one open with its neighbors, with gaps. */
export const pageLinks = (current: number, last: number): ReadonlyArray<number | "gap"> => {
  const keep = [
    ...new Set([1, current - 1, current, current + 1, last].filter((n) => n >= 1 && n <= last)),
  ].sort((a, b) => a - b);
  return keep.flatMap((page, index) => {
    const before = keep[index - 1];
    if (before === undefined || page - before === 1) return [page];
    return page - before === 2 ? [before + 1, page] : ["gap" as const, page];
  });
};

/** One page of the list: a link that a plain click turns in place, and a hover fetches ahead. */
const pageAnchor = (h: H, data: DashboardData, prefix: string, page: number) =>
  h.a
    .attr("href", dashPath({ ...queryOf(data), page }, "page", prefix))
    .on("click", plainClick(Msg.ChosePage({ page })), { preventDefault: true })
    .on("pointerenter", Msg.PrefetchPage({ page }))
    .on("focus", Msg.PrefetchPage({ page }));

/** Previous or Next: a link while that page exists, a dimmed button at the end. */
const pageStep = (
  h: H,
  data: DashboardData,
  prefix: string,
  action: "page-prev" | "page-next",
  target: number | null,
) => {
  const prev = action === "page-prev";
  const label = prev ? "Previous page" : "Next page";
  const text = h.span.class("pb-page-step-label").children(prev ? "Previous" : "Next");
  const icon = Icon(h, prev ? "chevronLeft" : "chevronRight", { size: 14 });
  const body = prev ? [icon, text] : [text, icon];
  return target === null
    ? h.button
        .class("pb-page-btn")
        .attrs({
          type: "button",
          disabled: "",
          "aria-disabled": "true",
          "aria-label": label,
          "data-action": action,
        })
        .children(body)
    : pageAnchor(h, data, prefix, target)
        .class("pb-page-btn")
        .attrs({ "aria-label": label, "data-action": action })
        .children(body);
};

/** Previous, the page numbers and Next, with a count of the rows shown. Hidden on one page. */
const pagination = (h: H, data: DashboardData, prefix: string) => {
  const size = pageSizeOf(data);
  if (data.total <= size) return undefined;
  const current = pageOf(data);
  const last = pageCountOf(data);
  const from = data.drafts.length === 0 ? 0 : data.offset + 1;
  const to = data.offset + data.drafts.length;
  return h.nav
    .class("pb-pagination")
    .attr("aria-label", "Pagination")
    .children(
      h.span
        .class("pb-pagination-summary pb-tabular")
        .children(`${count(from)}–${count(to)} of ${count(data.total)}`),
      h.div
        .class("pb-pagination-controls")
        .children(
          pageStep(h, data, prefix, "page-prev", current > 1 ? current - 1 : null),
          h.span
            .class("pb-page-links")
            .children(
              pageLinks(current, last).map((page, index) =>
                page === "gap"
                  ? h.span
                      .key(`gap${index}`)
                      .class("pb-page-gap")
                      .attr("aria-hidden", "true")
                      .children("…")
                  : page === current
                    ? h.span
                        .key(`page${page}`)
                        .class("pb-page-link pb-tabular")
                        .attr("aria-current", "page")
                        .children(count(page))
                    : pageAnchor(h, data, prefix, page)
                        .key(`page${page}`)
                        .class("pb-page-link pb-tabular")
                        .attr("aria-label", `Page ${page}`)
                        .children(count(page)),
              ),
            ),
          h.span.class("pb-page-of pb-tabular").children(`Page ${count(current)} / ${count(last)}`),
          pageStep(h, data, prefix, "page-next", current < last ? current + 1 : null),
        ),
    );
};

export const dashboardPage = (h: H, chrome: Chrome, model: Model) => {
  const data = model.data;
  const prefix = pathPrefix(chrome.baseUrl);
  const groups = groupDrafts(data.drafts, data.group, chrome.now);
  // The trash is always cards: Restore and Delete forever need room that a phone row lacks.
  const grid = model.layout === "grid" || data.view === "deleted";
  return [
    // The heading is for screen readers; the bar shows only while a pipeline runs.
    h.div
      .class("pb-page-head pb-page-head-list")
      .children(h.h1.children("Drafts"), pipelineIndicator(h, data)),
    alertOf(h, model.uploadOpen ? "" : model.notice),
    noDraftsYet(data) ? undefined : toolbar(h, chrome, model),
    chips(h, data),
    data.drafts.length === 0
      ? emptyState(h, chrome, data, model)
      : h.div
          .class("pb-list")
          .attrs({
            "data-layout": grid ? "grid" : "list",
            "data-view": data.view,
            "aria-busy": model.loading ? "true" : undefined,
            "data-selecting": model.selected.length > 0 ? "" : undefined,
          })
          .children(
            groups.map((group) =>
              h.section
                .key(group.key)
                .attr("aria-label", group.label === "" ? "Drafts" : group.label)
                .children(
                  group.label === ""
                    ? undefined
                    : h.div
                        .class("pb-group-head")
                        .children(
                          group.label,
                          groups.length < 2
                            ? undefined
                            : h.span.class("pb-tabular").children(String(group.drafts.length)),
                        ),
                  grid
                    ? h.div
                        .class("pb-grid")
                        .children(
                          group.drafts.map((draft) =>
                            draftCard(h, model, chrome.now, prefix, draft),
                          ),
                        )
                    : group.drafts.map((draft) => draftRow(h, model, chrome.now, prefix, draft)),
                ),
            ),
          ),
    pagination(h, data, prefix),
    bulkBar(h, model),
    uploadDialog(h, model),
  ];
};

// ---------------------------------------------------------------------------------------------
// Command palette
// ---------------------------------------------------------------------------------------------

export const paletteItemsOf = (chrome: Chrome, model: Model): ReadonlyArray<PaletteItem> =>
  paletteItems(chrome, model.data, model.theme, model.query);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `label` with each word of `query` wrapped in `<mark>`, case-insensitive. */
const highlighted = (h: H, label: string, query: string) => {
  const words = query
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  if (words.length === 0) return [label];
  const pattern = new RegExp(`(${words.map(escapeRegExp).join("|")})`, "gi");
  return markedNodes(
    h,
    label
      .split(pattern)
      .filter((part) => part !== "")
      .map((part) => ({
        text: part,
        mark: words.some((word) => word.toLowerCase() === part.toLowerCase()),
      })),
  );
};

export const palette = (h: H, chrome: Chrome, model: Model) => {
  const items = paletteItemsOf(chrome, model);
  const byValue = new Map(items.map((item) => [item.value, item] as const));
  return PbDialog(h, {
    key: "palette",
    open: model.palette,
    title: "Command palette",
    topLayer: true,
    popupClass: "pb-palette",
    viewportClass: "pb-palette-viewport",
    titleClass: "pb-palette-title",
    onOpenChange: (open) => (open ? Msg.OpenedPalette() : Msg.ClosedPalette()),
    children: [
      Combobox(h, {
        key: "palette-list",
        props: {
          open: false,
          value: null,
          inputValue: model.query,
          items: items.map((item) => ({ value: item.value, label: item.label, group: item.group })),
          filter: "none",
          inline: true,
          // The engine takes "always" (the first row is lit on open, not only after typing); the
          // kit's Combobox schema types the field as a boolean.
          // oxlint-disable-next-line executor/no-double-cast -- the engine's "always" mode is missing from the kit's prop type
          autoHighlight: "always" as unknown as boolean,
        },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => undefined,
          Picked: ({ value }) =>
            typeof value === "string" ? Msg.PickedPalette({ value }) : undefined,
          RequestedInputValue: ({ inputValue, reason }) =>
            reason === "item-press" ? undefined : Msg.EditedPalette({ value: inputValue }),
          Highlighted: ({ value }) => Msg.HighlightedPalette({ value }),
          Settled: () => undefined,
        },
        view: (combobox) =>
          h.div.class("pb-palette-body").children(
            combobox.inputGroup(h.div.class("pb-palette-input")).children(
              Icon(h, "search", { size: 16 }),
              combobox.input(
                h.input.class("pb-input").attrs({
                  placeholder: "Search drafts and commands",
                  "aria-label": "Search drafts and commands",
                  autocomplete: "off",
                  spellcheck: "false",
                }),
              ),
              // On a phone the palette fills the screen and Esc is not on the keyboard. This is
              // the way out; CSS hides it where the footer's Esc hint shows.
              IconButton(h, {
                icon: "x",
                label: "Close command palette",
                onPress: Msg.ClosedPalette(),
              }).class("pb-palette-close"),
            ),
            combobox.list(h.div.class("pb-palette-list")).children(
              combobox.groups.map((group) =>
                combobox.group({ element: h.div, group: group.key ?? "" }).children(
                  combobox
                    .groupLabel({
                      element: h.div.class("pb-palette-group-label"),
                      group: group.key ?? "",
                    })
                    .children(group.key ?? ""),
                  group.items.map((entry) => {
                    const item = byValue.get(entry.value);
                    return combobox
                      .item({ element: h.div.class("pb-palette-item"), value: entry.value })
                      .children(
                        Icon(h, item?.icon ?? "search", { size: 16 }),
                        h.span
                          .class("pb-palette-label")
                          .children(highlighted(h, entry.label, model.query)),
                        h.span.class("pb-palette-hint").children(item?.hint ?? ""),
                      );
                  }),
                ),
              ),
            ),
            combobox.empty(h.div.class("pb-palette-empty")).children("No results"),
          ),
      }),
      h.div
        .class("pb-palette-foot")
        .children(
          h.span.children(Kbd(h).children("↑"), Kbd(h).children("↓"), "Navigate"),
          h.span.children(Kbd(h).children("↵"), "Select"),
          h.span.children(Kbd(h).children("Esc"), "Close"),
        ),
    ],
  });
};

// ---------------------------------------------------------------------------------------------
// Keys and activate pages
// ---------------------------------------------------------------------------------------------

/** A narrow page's heading with its subtitle below it. */
const stackHead = (h: H, title: string, ...sub: ReadonlyArray<unknown>) =>
  h.div
    .class("pb-page-head pb-page-head-stack")
    .children(h.h1.children(title), h.p.class("pb-page-sub").children(sub as never));

const card = (h: H) => h.section.class("pb-card pb-card-pad");

const keyTime = (value: string): string =>
  value === "" ? "" : value.slice(0, 16).replace("T", " ");

export const keysPage = (h: H, chrome: Chrome, keys: ReadonlyArray<KeyRow>) => [
  h.div.class("pb-page-narrow pb-stack pb-keys").children(
    stackHead(
      h,
      "API keys",
      "In a terminal, run ",
      h.code.class("pb-cmd-pill").children("pressbed auth login"),
      " and paste a new key when it asks.",
    ),
    card(h).children(
      h.h2.children("Create a key"),
      h.form
        .class("pb-key-form")
        .attrs({ method: "post", action: `${pathPrefix(chrome.baseUrl)}/cli/auth/keys` })
        .children(
          csrfInput(h, chrome.csrf),
          h.label.class("pb-field-label").attr("for", "key-name").children("Key name"),
          h.div.class("pb-form-row").children(
            h.input.class("pb-input").attrs({
              id: "key-name",
              type: "text",
              name: "name",
              maxlength: "255",
              placeholder: "Laptop agent",
              required: "",
              autocomplete: "off",
            }),
            Button(h, { variant: "primary", type: "submit" }).children("Generate API key"),
          ),
        ),
    ),
    card(h).children(
      h.h2.children("Active keys"),
      keys.length === 0
        ? h.p.class("pb-keys-empty").children("No active keys yet. Generate one above.")
        : h.div.class("pb-table-wrap").children(
            h.table.class("pb-table pb-keys-table").children(
              h.thead.children(
                h.tr.children(
                  h.th.children("Name"),
                  h.th.children("Created"),
                  h.th.children("Last used"),
                  h.th.children(h.span.class("pb-sr-only").children("Action")),
                ),
              ),
              h.tbody.children(
                keys.map((key) =>
                  h.tr.key(key.keyId).children(
                    h.td.children(key.name),
                    h.td.class("pb-tabular").children(keyTime(key.createdAt)),
                    h.td
                      .class("pb-tabular")
                      .children(key.lastUsedAt === "" ? "Never" : keyTime(key.lastUsedAt)),
                    h.td.children(
                      h.form
                        .attrs({
                          method: "post",
                          action: `${pathPrefix(chrome.baseUrl)}/cli/auth/keys/${encodeURIComponent(key.keyId)}/revoke`,
                        })
                        .children(
                          csrfInput(h, chrome.csrf),
                          Button(h, {
                            variant: "destructive-outline",
                            size: "sm",
                            type: "submit",
                          }).children("Revoke"),
                        ),
                    ),
                  ),
                ),
              ),
            ),
          ),
    ),
  ),
];

const RESULT_TEXT: Readonly<
  Record<"approved" | "denied" | "missing", { readonly title: string; readonly body: string }>
> = {
  approved: {
    title: "CLI approved",
    body: "Return to your terminal. The CLI finishes sign-in.",
  },
  denied: { title: "CLI denied", body: "The CLI does not get a key." },
  missing: {
    title: "Code not found",
    body: "The code is wrong, used, or expired. Start again in the terminal.",
  },
};

export const activatePage = (h: H, chrome: Chrome, data: ActivateData) => {
  const back = LinkButton(h, { href: `${pathPrefix(chrome.baseUrl)}/dashboard` }).children(
    "Back to drafts",
  );
  if (data.result !== "") {
    const text = RESULT_TEXT[data.result];
    return [
      h.div
        .class("pb-page-narrow pb-stack")
        .children(card(h).children(h.h2.children(text.title), h.p.children(text.body), back)),
    ];
  }
  return [
    h.div.class("pb-page-narrow pb-stack pb-activate").children(
      stackHead(
        h,
        "Activate CLI",
        chrome.account === "" ? "Enter" : `Signed in as ${chrome.account}. Enter`,
        " the code shown in your terminal to approve CLI access. Codes expire in 10 minutes.",
      ),
      card(h).children(
        h.form
          .class("pb-activate-form")
          .attrs({ method: "get", action: `${pathPrefix(chrome.baseUrl)}/cli/activate` })
          .children(
            h.label.class("pb-field-label").attr("for", "code").children("Code from your terminal"),
            h.div.class("pb-form-row").children(
              h.input.class("pb-input pb-code-input").attrs({
                id: "code",
                name: "code",
                type: "text",
                maxlength: "16",
                value: data.code,
                placeholder: "ABCD-EFGH",
                autocomplete: "one-time-code",
                autocapitalize: "characters",
                autofocus: "",
                spellcheck: "false",
              }),
              Button(h, { variant: data.found ? "secondary" : "primary", type: "submit" }).children(
                "Continue",
              ),
            ),
          ),
      ),
      alertOf(
        h,
        data.code !== "" && !data.found
          ? "Pressbed cannot find that code. It can be wrong or expired."
          : "",
      ),
      data.found
        ? card(h).children(
            h.h2.children("Confirm this code"),
            h.p.class("pb-user-code").children(data.code),
            h.dl
              .class("pb-dl")
              .children(
                h.dt.children("Client"),
                h.dd.children(data.client),
                h.dt.children("Requested from"),
                h.dd.children(
                  data.from === ""
                    ? "Not known. Approve only a sign-in that you started."
                    : h.code.children(data.from),
                ),
                h.dt.children("Expires"),
                h.dd.class("pb-tabular").children(data.expires),
              ),
            h.p.children(
              data.publishTo.length > 0
                ? `This creates a 90-day key that can publish to: ${data.publishTo.map(workspaceLabel).join(", ")}.`
                : "This creates a 90-day key. Your account cannot publish to a workspace yet.",
              " Approving lets the CLI publish drafts as you until you revoke the key.",
            ),
            data.isAdmin
              ? h.p.class("pb-muted").children("The key acts as an admin on this server.")
              : undefined,
            alertOf(
              h,
              data.confirmError ? "Confirm that you started this sign-in before you approve." : "",
            ),
            h.form
              .class("pb-stack")
              .attrs({
                id: "approve-form",
                method: "post",
                action: `${pathPrefix(chrome.baseUrl)}/cli/activate`,
              })
              .children(
                csrfInput(h, chrome.csrf),
                h.input.attrs({ type: "hidden", name: "code", value: data.code }),
                h.label
                  .class("pb-confirm")
                  .children(
                    h.input.attrs({ type: "checkbox", name: "confirm", value: "1" }),
                    h.span.children("I started this sign-in in my terminal."),
                  ),
                h.div
                  .class("pb-actions")
                  .children(
                    Button(h, { variant: "primary", type: "submit" })
                      .attrs({ name: "decision", value: "approve" })
                      .children("Approve"),
                    Button(h, { type: "submit" })
                      .attrs({ name: "decision", value: "deny", formnovalidate: "" })
                      .children("Deny"),
                  ),
              ),
          )
        : undefined,
    ),
  ];
};
