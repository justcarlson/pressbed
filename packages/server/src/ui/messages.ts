/** The management app's model and messages. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { DashboardData, Direction, GroupName, SortName, Theme, ViewName } from "./model.ts";

export const UndoAction = Schema.Literals(["archive", "unarchive"]);
export type UndoAction = typeof UndoAction.Type;

export const Model = Schema.Struct({
  data: DashboardData,
  theme: Theme,
  /** The text in the search box. It leads `data.q` while a request is in flight. */
  search: Schema.String,
  /** Counts search edits, so only the last one fetches. */
  seq: Schema.Number,
  loading: Schema.Boolean,
  notice: Schema.String,
  selected: Schema.Array(Schema.String),
  /** The draft the keyboard cursor is on, or "". */
  cursor: Schema.String,
  favOpen: Schema.Boolean,
  account: Schema.Boolean,
  filter: Schema.Boolean,
  display: Schema.Boolean,
  /** The draft whose row menu is open, or "". */
  rowMenu: Schema.String,
  palette: Schema.Boolean,
  query: Schema.String,
  /** The palette item the highlight is on, or "". */
  highlighted: Schema.String,
  undo: Schema.NullOr(Schema.Struct({ ids: Schema.Array(Schema.String), action: UndoAction })),
});
export type Model = typeof Model.Type;

export const Msg = UiSchema.TaggedEnum({
  Ignored: {},
  // Palette
  OpenedPalette: {},
  ClosedPalette: {},
  EditedPalette: { value: Schema.String },
  HighlightedPalette: { value: Schema.NullOr(Schema.String) },
  PickedPalette: { label: Schema.String },
  // Overlays
  SetAccount: { open: Schema.Boolean },
  SetFilter: { open: Schema.Boolean },
  SetDisplay: { open: Schema.Boolean },
  SetRowMenu: { id: Schema.String, open: Schema.Boolean },
  ChoseTheme: { theme: Theme },
  // Query
  EditedSearch: { value: Schema.String },
  SettledSearch: { seq: Schema.Number },
  ChoseView: { view: ViewName },
  ChoseSort: { sort: SortName },
  ChoseDirection: { direction: Direction },
  ChoseGroup: { group: GroupName },
  ChoseTag: { tag: Schema.String },
  ChoseRepo: { repo: Schema.String },
  ClearedFilters: {},
  LoadedDashboard: { data: DashboardData },
  FailedRequest: { message: Schema.String },
  // Rows
  ToggledFavOpen: { open: Schema.Boolean },
  ToggledStar: { id: Schema.String },
  ToggledSelect: { id: Schema.String, checked: Schema.Boolean },
  ClearedSelection: {},
  RequestedArchive: { ids: Schema.Array(Schema.String) },
  RequestedUnarchive: { ids: Schema.Array(Schema.String) },
  Undid: {},
  FinishedPost: { ok: Schema.Boolean, refresh: Schema.Boolean },
  PickedRowMenu: { id: Schema.String, value: Schema.String },
  CopiedLink: { ok: Schema.Boolean },
  // Keyboard
  MovedCursor: { delta: Schema.Number },
  PressedEnter: {},
  PressedOpen: {},
  PressedSelect: {},
  PressedStar: {},
  PressedArchive: {},
  FocusedSearch: {},
});
export type Msg = typeof Msg.Type;
