/** The management app's model and messages. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
  DashboardData,
  DetailData,
  Direction,
  GroupName,
  ShareOutcome,
  SharingData,
  SortName,
  Theme,
  ViewName,
} from "./model.ts";

export const UndoAction = Schema.Literals(["archive", "unarchive"]);
export type UndoAction = typeof UndoAction.Type;

/** One archive or unarchive that its toast can undo. `toastId` names that toast. */
export const UndoEntry = Schema.Struct({
  toastId: Schema.String,
  ids: Schema.Array(Schema.String),
  action: UndoAction,
});
export type UndoEntry = typeof UndoEntry.Type;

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
  /** The changes that open Undo toasts can still reverse, oldest first. */
  undos: Schema.Array(UndoEntry),
  /** Counts Undo toasts, so each one gets its own id. */
  toastSeq: Schema.Number,
  // Draft detail, share and connect
  /** The draft page's live copy: star, archive, disable and tag changes land here first. */
  detail: Schema.NullOr(DetailData),
  /** The live sharing state of the detail or share page. */
  sharing: Schema.NullOr(SharingData),
  shareOpen: Schema.Boolean,
  moreMenu: Schema.Boolean,
  deleteOpen: Schema.Boolean,
  /** What the user typed in the delete confirmation. */
  deleteText: Schema.String,
  /** The version whose audit drawer is open, or 0. */
  auditVersion: Schema.Number,
  /** The copy button that shows "Copied", or "". */
  copied: Schema.String,
  copySeq: Schema.Number,
  /** `true` when the browser offers `navigator.share`. Detected after mount. */
  canShare: Schema.Boolean,
  tagInput: Schema.String,
  inviteOpen: Schema.Boolean,
  inviteInput: Schema.String,
  invitePick: Schema.NullOr(Schema.String),
  inviteRole: Schema.String,
  /** The select whose list is open, or "". */
  openSelect: Schema.String,
  connectTab: Schema.String,
  busy: Schema.Boolean,
});
export type Model = typeof Model.Type;

export const Msg = UiSchema.TaggedEnum({
  Ignored: {},
  // Palette
  OpenedPalette: {},
  ClosedPalette: {},
  EditedPalette: { value: Schema.String },
  HighlightedPalette: { value: Schema.NullOr(Schema.String) },
  PickedPalette: { value: Schema.String },
  // Overlays
  SetAccount: { open: Schema.Boolean },
  SetFilter: { open: Schema.Boolean },
  SetDisplay: { open: Schema.Boolean },
  SetRowMenu: { id: Schema.String, open: Schema.Boolean },
  ScrolledPage: {},
  ChoseTheme: { theme: Theme },
  ToggledTheme: {},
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
  /** Undo the change behind the toast `toastId`. */
  Undid: { toastId: Schema.String },
  FinishedPost: { ok: Schema.Boolean, refresh: Schema.Boolean },
  FinishedDetail: { ok: Schema.Boolean, previous: DetailData },
  PickedRowMenu: { id: Schema.String, value: Schema.String },
  CopiedLink: { ok: Schema.Boolean },
  // Keyboard
  MovedCursor: { delta: Schema.Number },
  PressedEnter: {},
  PressedEscape: {},
  PressedOpen: {},
  PressedSelect: {},
  PressedStar: {},
  PressedArchive: {},
  FocusedSearch: {},
  // Draft detail
  SetShare: { open: Schema.Boolean, reason: Schema.optional(Schema.String) },
  SetMoreMenu: { open: Schema.Boolean },
  PickedMore: { value: Schema.String },
  SetDelete: { open: Schema.Boolean },
  EditedDelete: { value: Schema.String },
  ConfirmedDelete: {},
  SetAudit: { version: Schema.Number },
  Copy: { key: Schema.String, text: Schema.String, note: Schema.optional(Schema.String) },
  Copied: { key: Schema.String, ok: Schema.Boolean, note: Schema.optional(Schema.String) },
  ResetCopied: { seq: Schema.Number },
  DetectedShare: { available: Schema.Boolean },
  Shared: { title: Schema.String, url: Schema.String },
  FinishedShare: { outcome: ShareOutcome },
  EditedTag: { value: Schema.String },
  AddedTag: {},
  RemovedTag: { tag: Schema.String },
  // Share panel
  SetInvite: { open: Schema.Boolean },
  EditedInvite: { value: Schema.String },
  PickedInvite: { value: Schema.NullOr(Schema.String) },
  ChoseInviteRole: { role: Schema.String },
  Invited: {},
  SetSelect: { key: Schema.String, open: Schema.Boolean },
  ChoseGrantRole: { type: Schema.String, value: Schema.String, role: Schema.String },
  Revoked: { type: Schema.String, value: Schema.String },
  ChoseAccess: { value: Schema.String },
  ChoseWorkspace: { value: Schema.String },
  LoadedSharing: { sharing: SharingData },
  // Connect
  ChoseConnectTab: { value: Schema.String },
});
export type Msg = typeof Msg.Type;
