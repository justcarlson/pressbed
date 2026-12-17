/**
 * The artifact gallery's data and messages. Browser-safe: the server renders it from `GalleryProps`
 * and the browser hydrates the same props. Every filter, search and page step is a pure function of
 * the Model, so the whole list is drawn from the props the server sent.
 */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Theme } from "../../ui/model.ts";

/** An artifact in the folder with this name is archived. There is no separate archive flag. */
export const ARCHIVE_FOLDER = "Archive";

/** Cards per page; "Show more" adds this many. */
export const PAGE_SIZE = 12;

/** "Recent" shows the newest few, not the whole library. */
export const RECENT_LIMIT = 12;

/** The folder name a person types: one short line. */
export const MAX_FOLDER_LENGTH = 100;

/** Types a person can start from the New dialog, in the order the dialog lists them. */
export const CREATE_TYPES = ["doc", "sheet", "design", "slides", "whiteboard", "page"] as const;

/** The type tabs, in order. */
export const TYPE_TABS = ["page", "design", "slides", "doc", "sheet", "whiteboard"] as const;

export const AttentionState = Schema.Literals(["", "requested", "failed"]);
export type AttentionState = typeof AttentionState.Type;

export const Item = Schema.Struct({
  id: Schema.String,
  /** What a link uses: the slug, else the id. */
  ref: Schema.String,
  title: Schema.String,
  type: Schema.String,
  folder: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  role: Schema.String,
  /** `requested` or `failed` when a comment waits on the agent. */
  attention: AttentionState,
});
export type Item = typeof Item.Type;

export const GalleryProps = Schema.Struct({
  baseUrl: Schema.String,
  /** The CSRF token for a signed-in session; empty for a passive reader. */
  csrf: Schema.String,
  theme: Theme,
  /** Who is signed in: a name for the sidebar footer. */
  owner: Schema.String,
  /** The sign-in name under it, blurred until it is hovered or focused. */
  login: Schema.String,
  /** `false` for a passive reader: no New, no filing, no archive. */
  writable: Schema.Boolean,
  items: Schema.Array(Item),
});
export type GalleryProps = typeof GalleryProps.Type;

export const Scope = Schema.Literals(["recent", "all", "archive", "folder"]);
export type Scope = typeof Scope.Type;

export const Layout = Schema.Literals(["grid", "list"]);
export type Layout = typeof Layout.Type;

export const Group = Schema.Literals(["types", "folders"]);
export type Group = typeof Group.Type;

export const Model = Schema.Struct({
  items: Schema.Array(Item),
  scope: Scope,
  folder: Schema.String,
  /** `all` or one of the type names. */
  type: Schema.String,
  query: Schema.String,
  layout: Layout,
  shown: Schema.Number,
  sidebar: Schema.Boolean,
  typesOpen: Schema.Boolean,
  foldersOpen: Schema.Boolean,
  openFolders: Schema.Array(Schema.String),
  theme: Theme,
  newOpen: Schema.Boolean,
  newTitle: Schema.String,
  newType: Schema.String,
  busy: Schema.Boolean,
  notice: Schema.String,
  /** The id of the card whose overflow menu is open. */
  menu: Schema.String,
  /** The id of the artifact the "File in folder" dialog is for. */
  fileFor: Schema.String,
  fileName: Schema.String,
});
export type Model = typeof Model.Type;

export const Msg = UiSchema.TaggedEnum({
  Ignored: {},
  SetSidebar: { open: Schema.Boolean },
  ChoseScope: { scope: Scope, folder: Schema.String },
  ChoseType: { type: Schema.String },
  ChoseLibraryType: { type: Schema.String },
  EditedQuery: { value: Schema.String },
  FocusedSearch: {},
  ChoseLayout: { layout: Layout },
  ShowedMore: {},
  ToggledGroup: { group: Group },
  ToggledFolder: { name: Schema.String },
  ChoseTheme: { theme: Theme },
  SetNew: { open: Schema.Boolean },
  EditedNewTitle: { value: Schema.String },
  ChoseNewType: { type: Schema.String },
  SubmittedNew: {},
  FinishedNew: { ok: Schema.Boolean, href: Schema.String, message: Schema.String },
  SetMenu: { id: Schema.String, open: Schema.Boolean },
  PickedMenu: { id: Schema.String, value: Schema.String },
  SetFile: { id: Schema.String, open: Schema.Boolean },
  EditedFolder: { value: Schema.String },
  SubmittedFile: {},
  FinishedPatch: {
    id: Schema.String,
    ok: Schema.Boolean,
    previous: Schema.NullOr(Schema.String),
    message: Schema.String,
  },
  DismissedNotice: {},
});
export type Msg = typeof Msg.Type;

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

export const isArchived = (item: Item): boolean => item.folder === ARCHIVE_FOLDER;

export const liveItems = (items: ReadonlyArray<Item>): ReadonlyArray<Item> =>
  items.filter((item) => !isArchived(item));

/** Newest first; a stable tie-break on the id keeps the order the same on server and browser. */
const newestFirst = (items: ReadonlyArray<Item>): ReadonlyArray<Item> =>
  [...items].sort((a, b) =>
    a.updatedAt === b.updatedAt ? a.id.localeCompare(b.id) : b.updatedAt.localeCompare(a.updatedAt),
  );

/**
 * The items of the scope alone, before the type tab and search narrow them. "Recent" keeps only
 * the newest few while the view is plain; a type tab or a search looks through the whole live
 * library, so an older artifact can still be found.
 */
export const scopeItems = (model: Model): ReadonlyArray<Item> => {
  if (model.scope === "archive") return newestFirst(model.items.filter(isArchived));
  if (model.scope === "folder") {
    return newestFirst(liveItems(model.items).filter((item) => item.folder === model.folder));
  }
  const live = newestFirst(liveItems(model.items));
  const narrowed = model.type !== "all" || model.query.trim() !== "";
  return model.scope === "recent" && !narrowed ? live.slice(0, RECENT_LIMIT) : live;
};

const matches = (item: Item, query: string): boolean => {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return (
    item.title.toLowerCase().includes(needle) ||
    item.type.toLowerCase().includes(needle) ||
    (item.folder ?? "").toLowerCase().includes(needle)
  );
};

/** Everything the scope, type tab and search leave: the whole list, before paging. */
export const filtered = (model: Model): ReadonlyArray<Item> =>
  scopeItems(model).filter(
    (item) => (model.type === "all" || item.type === model.type) && matches(item, model.query),
  );

/** The cards on screen: the filtered list cut to the current page. */
export const pageOfItems = (model: Model): ReadonlyArray<Item> =>
  filtered(model).slice(0, model.shown);

export interface Counted {
  readonly name: string;
  readonly count: number;
}

export const typeCounts = (items: ReadonlyArray<Item>): ReadonlyArray<Counted> =>
  TYPE_TABS.map((name) => ({
    name,
    count: liveItems(items).filter((item) => item.type === name).length,
  }));

export const folderCounts = (items: ReadonlyArray<Item>): ReadonlyArray<Counted> => {
  const counts = new Map<string, number>();
  for (const item of liveItems(items)) {
    if (item.folder === null) continue;
    counts.set(item.folder, (counts.get(item.folder) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const itemsIn = (items: ReadonlyArray<Item>, folder: string): ReadonlyArray<Item> =>
  newestFirst(liveItems(items).filter((item) => item.folder === folder));

/** The items that wait on the agent. Shown only on the plain library views. */
export const attentionItems = (model: Model): ReadonlyArray<Item> => {
  const plain =
    (model.scope === "all" || model.scope === "recent") &&
    model.type === "all" &&
    model.query.trim() === "";
  if (!plain || model.items.length === 0) return [];
  const waiting = newestFirst(liveItems(model.items).filter((item) => item.attention !== ""));
  return [
    ...waiting.filter((item) => item.attention === "failed"),
    ...waiting.filter((item) => item.attention !== "failed"),
  ];
};

const SCOPE_TITLES = {
  recent: "Recent",
  all: "All artifacts",
  archive: "Archive",
} as const;

export const titleOf = (model: Model): string =>
  model.scope === "folder" ? model.folder : SCOPE_TITLES[model.scope];

export const breadcrumbOf = (model: Model): ReadonlyArray<string> =>
  model.scope === "folder"
    ? ["Library", "Folders", model.folder]
    : ["Library", SCOPE_TITLES[model.scope]];

/** A link to the artifact's page. */
export const hrefOf = (prefix: string, item: Item): string =>
  `${prefix}/f/${encodeURIComponent(item.ref)}`;

/** A clean folder name, or `""` when there is none. */
export const cleanFolder = (name: string): string =>
  name
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, MAX_FOLDER_LENGTH);

/** The day an artifact changed, as written: `2026-12-16`. Never the clock, so the markup is stable. */
export const dayOf = (updatedAt: string): string => updatedAt.slice(0, 10);

export const initialModel = (props: GalleryProps): Model => ({
  items: props.items,
  scope: "recent",
  folder: "",
  type: "all",
  query: "",
  layout: "grid",
  shown: PAGE_SIZE,
  sidebar: false,
  typesOpen: true,
  foldersOpen: true,
  openFolders: [],
  theme: props.theme,
  newOpen: false,
  newTitle: "",
  newType: "doc",
  busy: false,
  notice: "",
  menu: "",
  fileFor: "",
  fileName: "",
});
