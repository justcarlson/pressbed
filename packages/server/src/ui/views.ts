/**
 * The management app's views: plain functions of `h`, the page chrome and the model. The app wires
 * them to messages in `app.ts`; the static pages reuse the same pieces without a model.
 */
import type { Html } from "effect/ui/html";
import { Combobox } from "effect/ui/kit";
import {
  AppShell,
  Avatar,
  Badge,
  type BreadcrumbItem,
  Button,
  EmptyState,
  Icon,
  IconButton,
  type IconName,
  Kbd,
  PbCheckbox,
  PbCollapsible,
  PbDialog,
  PbMenu,
  type PbMenuItem,
  PbPopover,
} from "../design-system/index.ts";
import { type Model, Msg } from "./messages.ts";
import { NAV_HREFS, NAV_LABELS, NAVS } from "./nav.ts";
import {
  type ActivateData,
  type Chrome,
  type DashboardData,
  defaultDirection,
  type Draft,
  dashPath,
  draftPath,
  exactTime,
  GROUP_LABELS,
  GROUPS,
  groupDrafts,
  type KeyRow,
  pathPrefix,
  queryOf,
  relativeAge,
  roleName,
  SORT_LABELS,
  SORTS,
  snippetParts,
  THEME_LABELS,
  type Theme,
  VIEW_LABELS,
  VIEWS,
  type ViewName,
  workspaceLabel,
} from "./model.ts";
import { hasActiveFilter, type PaletteItem, paletteItems } from "./state.ts";

type H = Html.H<Msg>;

const THEMES: ReadonlyArray<Theme> = ["system", "light", "dark"];

const FAVORITE_CAP = 8;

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
                  .attr("type", "submit")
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

const themeToggle = (h: H, model: Model) =>
  IconButton(h, {
    icon: model.theme === "light" ? "moon" : "sun",
    label: "Toggle theme",
    onPress: Msg.ToggledTheme(),
  })
    .class("pb-theme-toggle pb-header-icon")
    .attr("data-theme-toggle", "");

export const shell = <C extends ReadonlyArray<unknown>>(
  h: H,
  chrome: Chrome,
  model: Model,
  crumb: string | ReadonlyArray<BreadcrumbItem>,
  // The body: any children `h` accepts.
  children: C,
) =>
  AppShell(h, {
    breadcrumb: [
      { label: "Pressbed", href: `${pathPrefix(chrome.baseUrl)}/dashboard` },
      ...(typeof crumb === "string" ? [{ label: crumb }] : crumb),
    ],
    homeHref: `${pathPrefix(chrome.baseUrl)}/dashboard`,
    onCommand: Msg.OpenedPalette(),
    account: [themeToggle(h, model), accountMenu(h, chrome, model)],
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

const choice = (h: H, label: string, pressed: boolean, message: Msg) =>
  Button(h, { size: "sm", onPress: message })
    .class("pb-choice")
    .attr("aria-pressed", aria(pressed))
    .children(pressed ? Icon(h, "check", { size: 12 }) : undefined, label);

const field = (h: H, label: string, body: ReadonlyArray<unknown>) =>
  h.div.class("pb-field").children(h.span.class("pb-field-label").children(label), body as never);

/** One full-width segmented row: each choice takes an equal share. */
const segmented = (h: H, label: string, children: ReadonlyArray<unknown>) =>
  h.div
    .class("pb-segmented")
    .attrs({ role: "group", "aria-label": label })
    .children(children as never);

const filterPanel = (h: H, chrome: Chrome, data: DashboardData) => [
  field(
    h,
    "Tags",
    data.tags.length === 0
      ? [h.span.class("pb-muted").children("No tags yet")]
      : [
          h.div
            .class("pb-choice-row")
            .children(
              data.tags
                .slice(0, 30)
                .map((tag) =>
                  choice(
                    h,
                    `${tag.name} · ${tag.count}`,
                    data.tag === tag.name,
                    Msg.ChoseTag({ tag: data.tag === tag.name ? "" : tag.name }),
                  ),
                ),
            ),
        ],
  ),
  field(
    h,
    "Repository",
    data.repos.length === 0
      ? [h.span.class("pb-muted").children("No repositories yet")]
      : [
          h.div
            .class("pb-choice-row")
            .children(
              data.repos
                .slice(0, 30)
                .map((repo) =>
                  choice(
                    h,
                    `${repo.name} · ${repo.count}`,
                    data.repo === repo.name,
                    Msg.ChoseRepo({ repo: data.repo === repo.name ? "" : repo.name }),
                  ),
                ),
            ),
        ],
  ),
  chrome.workspaces.length < 2
    ? undefined
    : field(h, "Workspace", [
        h.div
          .class("pb-choice-row")
          .children(
            chrome.workspaces.map((workspace) =>
              h.span.key(workspace).class("pb-tag").children(workspaceLabel(workspace)),
            ),
          ),
      ]),
];

const displayPanel = (h: H, data: DashboardData) => [
  field(h, "Sort", [
    segmented(
      h,
      "Sort",
      SORTS.filter((sort) => sort !== "relevance" || data.q !== "").map((sort) =>
        choice(h, SORT_LABELS[sort], data.sort === sort, Msg.ChoseSort({ sort })),
      ),
    ),
  ]),
  field(h, "Direction", [
    segmented(h, "Direction", [
      choice(h, "Asc", data.direction === "asc", Msg.ChoseDirection({ direction: "asc" })),
      choice(h, "Desc", data.direction === "desc", Msg.ChoseDirection({ direction: "desc" })),
    ]),
  ]),
  field(h, "Group", [
    segmented(
      h,
      "Group",
      GROUPS.map((group) =>
        choice(h, GROUP_LABELS[group], data.group === group, Msg.ChoseGroup({ group })),
      ),
    ),
  ]),
];

const viewTabs = (h: H, data: DashboardData, prefix: string) =>
  h.nav
    .class("pb-view-tabs")
    .attr("aria-label", "Views")
    .children(
      VIEWS.map((view: ViewName) =>
        h.a
          .key(view)
          .class("pb-view-tab")
          .attrs({
            href: dashPath({ ...queryOf(data), view }, "page", prefix),
            "aria-current": data.view === view ? "page" : undefined,
          })
          .on("click", plainClick(Msg.ChoseView({ view })), { preventDefault: true })
          .children(
            VIEW_LABELS[view],
            h.span.class("pb-tabular").children(String(data.counts[view])),
          ),
      ),
    );

const searchBox = (h: H, model: Model, prefix: string) =>
  h.form
    .class("pb-search")
    .attrs({ method: "get", action: `${prefix}/dashboard`, role: "search" })
    .on("submit", Msg.Ignored(), { preventDefault: true })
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

const activeFilterCount = (data: DashboardData): number =>
  (data.tag === "" ? 0 : 1) + (data.repo === "" ? 0 : 1);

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
          "Filter",
          filters === 0 ? undefined : h.span.class("pb-tabular").children(String(filters)),
        ],
        popupClass: "pb-filter-panel",
        align: "end",
        stayOnAxis: true,
        onOpenChange: (open) => Msg.SetFilter({ open }),
        children: filterPanel(h, chrome, data),
      }),
      PbPopover(h, {
        key: "display",
        open: model.display,
        trigger: "Display",
        triggerContent: [Icon(h, "sliders", { size: 14 }), "Display"],
        popupClass: "pb-display-panel",
        align: "end",
        stayOnAxis: true,
        onOpenChange: (open) => Msg.SetDisplay({ open }),
        children: displayPanel(h, data),
      }),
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

const favoriteCard = (h: H, draft: Draft, prefix: string) =>
  h.article
    .key(draft.draftId)
    .class("pb-fav-card")
    .children(
      h.div
        .class("pb-fav-top")
        .children(
          starButton(h, draft),
          h.a
            .class("pb-fav-title")
            .attr("href", draftPath(draft.draftId, prefix))
            .children(draft.title),
        ),
      h.div
        .class("pb-fav-meta")
        .children(
          Badge(h).children(`v${Math.max(draft.versionCount, 1)}`),
          draft.tags[0] === undefined ? undefined : h.span.children(draft.tags[0]),
        ),
    );

const favorites = (h: H, model: Model, prefix: string) => {
  const data = model.data;
  if (data.view !== "active" || data.favorites.length === 0 || hasActiveFilter(data)) {
    return undefined;
  }
  const shown = data.favorites.slice(0, FAVORITE_CAP);
  const more = data.favorites.length - shown.length;
  return h.section
    .class("pb-fav")
    .attr("aria-label", "Favorites")
    .children(
      h.div.class("pb-fav-wide").children(
        PbCollapsible(h, {
          key: "favorites",
          open: model.favOpen,
          trigger: "Favorites",
          count: data.favorites.length,
          onOpenChange: (open) => Msg.ToggledFavOpen({ open }),
          children: [
            h.div
              .class("pb-fav-grid")
              .children(shown.map((draft) => favoriteCard(h, draft, prefix))),
            more > 0
              ? h.a
                  .class("pb-link-row")
                  .attr("href", dashPath({ ...queryOf(data), view: "favorites" }, "page", prefix))
                  .on("click", plainClick(Msg.ChoseView({ view: "favorites" })), {
                    preventDefault: true,
                  })
                  .children(`View all ${data.favorites.length}`)
              : undefined,
          ],
        }),
      ),
      h.a
        .class("pb-fav-summary")
        .attr("href", dashPath({ ...queryOf(data), view: "favorites" }, "page", prefix))
        .on("click", plainClick(Msg.ChoseView({ view: "favorites" })), { preventDefault: true })
        .children(
          Icon(h, "starFilled", { size: 14 }),
          "Favorites",
          h.span.class("pb-tabular").children(String(data.favorites.length)),
        ),
    );
};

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
  view === "archived" || draft.archived
    ? { value: "unarchive", label: "Unarchive", icon: "archive" }
    : { value: "archive", label: "Archive", icon: "archive" },
  draft.disabled
    ? { value: "enable", label: "Enable", icon: "check" }
    : { value: "disable", label: "Disable", icon: "lock", destructive: true },
];

const descriptionNodes = (h: H, draft: Draft) => {
  const parts = snippetParts(draft.snippet);
  if (parts.length > 0) {
    return parts.map((part, index) =>
      part.mark
        ? h.mark.key(`m${index}`).children(part.text)
        : h.span.key(`t${index}`).children(part.text),
    );
  }
  return draft.description === "" ? [] : [draft.description];
};

const draftRow = (h: H, model: Model, now: number, prefix: string, draft: Draft) => {
  const id = draft.draftId;
  const shared = model.data.view === "shared";
  const selected = model.selected.includes(id);
  const age = relativeAge(draft.updatedAt, now);
  const tags = draft.tags;
  return h.article
    .key(id)
    .class("pb-row")
    .attrs({
      "data-draft-row": "",
      "data-draft-id": id,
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
        shared
          ? h.a
              .class("pb-row-title")
              .attrs({
                href: draft.shareUrl === "" ? draftPath(id, prefix) : draft.shareUrl,
                rel: "noopener",
                "data-col": "title",
              })
              .children(draft.title)
          : h.a
              .class("pb-row-title")
              .attrs({ href: draftPath(id, prefix), "data-col": "title" })
              .children(draft.title),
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
        h.span
          .class("pb-row-version")
          .attr("data-col", "version")
          .children(`v${Math.max(draft.versionCount, 1)}`),
        h.span
          .class("pb-row-age")
          .attrs({ title: exactTime(draft.updatedAt), "data-col": "age" })
          .children(age),
      ),
      h.div.class("pb-row-actions").children(
        shared
          ? h.a
              .class("pb-button")
              .attrs({
                "data-variant": "secondary",
                "data-size": "sm",
                href: draft.shareUrl === "" ? draftPath(id, prefix) : draft.shareUrl,
                rel: "noopener",
                "data-row-action": "open",
              })
              .children("Open")
          : [
              h.a
                .class("pb-button")
                .attrs({
                  "data-variant": "secondary",
                  "data-size": "sm",
                  href: `${draftPath(id, prefix)}/share?return=${encodeURIComponent(dashPath(queryOf(model.data)))}`,
                  "data-row-action": "share",
                })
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

/** The same terminal command the Connect page shows first: the default npx spec, then this server. */
const CONNECT_NPX_SPEC = "github:justcarlson/pressbed";
const shellWord = (text: string): string =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replace(/'/gu, `'"'"'`)}'`;
const connectCommand = (baseUrl: string): string =>
  `npx -y ${CONNECT_NPX_SPEC} connect ${shellWord(baseUrl.replace(/\/+$/u, ""))}`;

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
        h.a
          .class("pb-button")
          .attrs({
            "data-variant": "primary",
            "data-size": "md",
            href: `${pathPrefix(chrome.baseUrl)}/connect`,
          })
          .children("Connect"),
        h.a
          .class("pb-button")
          .attrs({
            "data-variant": "secondary",
            "data-size": "md",
            href: `${pathPrefix(chrome.baseUrl)}/connect#self-host`,
          })
          .children("Deploy your own"),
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
  return EmptyState(h, {
    icon: "folder",
    title: `No ${VIEW_LABELS[data.view].toLowerCase()} drafts`,
  });
};

const bulkBar = (h: H, model: Model) =>
  model.selected.length === 0
    ? undefined
    : h.div
        .class("pb-bulk")
        .attrs({ role: "region", "aria-label": "Bulk actions" })
        .children(
          h.span.class("pb-bulk-count").children(`${model.selected.length} selected`),
          model.data.view === "archived"
            ? Button(h, {
                size: "sm",
                onPress: Msg.RequestedUnarchive({ ids: model.selected }),
              }).children(Icon(h, "archive", { size: 14 }), "Unarchive")
            : Button(h, {
                size: "sm",
                onPress: Msg.RequestedArchive({ ids: model.selected }),
              }).children(Icon(h, "archive", { size: 14 }), "Archive"),
          Button(h, { size: "sm", variant: "ghost", onPress: Msg.ClearedSelection() }).children(
            "Clear selection",
          ),
        );

/** A new account: nothing in any view and no search or filter. The toolbar has nothing to act on. */
const noDraftsYet = (data: DashboardData): boolean =>
  !hasActiveFilter(data) && VIEWS.every((view) => data.counts[view] === 0);

export const dashboardPage = (h: H, chrome: Chrome, model: Model) => {
  const data = model.data;
  const groups = groupDrafts(data.drafts, data.group, chrome.now);
  return [
    h.div.class("pb-page-head pb-page-head-list").children(h.h1.children("Drafts")),
    model.notice === ""
      ? undefined
      : h.p.class("pb-notice").attr("role", "alert").children(model.notice),
    noDraftsYet(data) ? undefined : toolbar(h, chrome, model),
    chips(h, data),
    favorites(h, model, pathPrefix(chrome.baseUrl)),
    data.drafts.length === 0
      ? emptyState(h, chrome, data, model)
      : h.div
          .class("pb-list")
          .attrs({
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
                  group.drafts.map((draft) =>
                    draftRow(h, model, chrome.now, pathPrefix(chrome.baseUrl), draft),
                  ),
                ),
            ),
          ),
    bulkBar(h, model),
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
  return label
    .split(pattern)
    .filter((part) => part !== "")
    .map((part, index) =>
      words.some((word) => word.toLowerCase() === part.toLowerCase())
        ? h.mark.key(`m${index}`).children(part)
        : h.span.key(`t${index}`).children(part),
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

const keyTime = (value: string): string =>
  value === "" ? "" : value.slice(0, 16).replace("T", " ");

export const keysPage = (h: H, chrome: Chrome, keys: ReadonlyArray<KeyRow>) => [
  h.div.class("pb-page-narrow pb-stack pb-keys").children(
    h.div
      .class("pb-page-head pb-page-head-stack")
      .children(
        h.h1.children("API keys"),
        h.p
          .class("pb-page-sub")
          .children(
            "In a terminal, run ",
            h.code.class("pb-cmd-pill").children("pressbed auth login"),
            " and paste a new key when it asks.",
          ),
      ),
    h.section.class("pb-card pb-card-pad").children(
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
            h.button
              .class("pb-button")
              .attrs({ type: "submit", "data-variant": "primary", "data-size": "md" })
              .children("Generate API key"),
          ),
        ),
    ),
    h.section.class("pb-card pb-card-pad").children(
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
                          h.button
                            .class("pb-button")
                            .attrs({
                              type: "submit",
                              "data-variant": "destructive-outline",
                              "data-size": "sm",
                            })
                            .children("Revoke"),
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
  const back = h.a
    .class("pb-button")
    .attrs({
      "data-variant": "secondary",
      "data-size": "md",
      href: `${pathPrefix(chrome.baseUrl)}/dashboard`,
    })
    .children("Back to drafts");
  if (data.result !== "") {
    const text = RESULT_TEXT[data.result];
    return [
      h.div
        .class("pb-page-narrow pb-stack")
        .children(
          h.section
            .class("pb-card pb-card-pad")
            .children(h.h2.children(text.title), h.p.children(text.body), back),
        ),
    ];
  }
  return [
    h.div.class("pb-page-narrow pb-stack pb-activate").children(
      h.div
        .class("pb-page-head pb-page-head-stack")
        .children(
          h.h1.children("Activate CLI"),
          h.p
            .class("pb-page-sub")
            .children(
              chrome.account === "" ? "Enter" : `Signed in as ${chrome.account} — enter`,
              " the code shown in your terminal to approve CLI access. Codes expire in 10 minutes.",
            ),
        ),
      h.section.class("pb-card pb-card-pad").children(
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
              h.button
                .class("pb-button")
                .attrs({ type: "submit", "data-variant": "primary", "data-size": "md" })
                .children("Continue"),
            ),
          ),
      ),
      data.code !== "" && !data.found
        ? h.p
            .class("pb-notice")
            .attr("role", "alert")
            .children("Pressbed cannot find that code. It can be wrong or expired.")
        : undefined,
      data.found
        ? h.section.class("pb-card pb-card-pad").children(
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
            data.confirmError
              ? h.p
                  .class("pb-notice")
                  .attr("role", "alert")
                  .children("Confirm that you started this sign-in before you approve.")
              : undefined,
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
                h.div.class("pb-actions").children(
                  h.button
                    .class("pb-button")
                    .attrs({
                      type: "submit",
                      name: "decision",
                      value: "approve",
                      "data-variant": "primary",
                      "data-size": "md",
                    })
                    .children("Approve"),
                  h.button
                    .class("pb-button")
                    .attrs({
                      type: "submit",
                      name: "decision",
                      value: "deny",
                      "data-variant": "secondary",
                      "data-size": "md",
                      formnovalidate: "",
                    })
                    .children("Deny"),
                ),
              ),
          )
        : undefined,
    ),
  ];
};

export { defaultDirection };
