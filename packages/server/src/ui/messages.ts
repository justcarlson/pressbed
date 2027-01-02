/** The management app's model and messages. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
  DashboardData,
  DetailData,
  Direction,
  Draft,
  GroupName,
  Layout,
  ManifestEntry,
  PublicShareRow,
  PublicSharing,
  ScanFindingRow,
  ShareOutcome,
  SharingData,
  SortName,
  Theme,
  ViewerData,
  ViewName,
} from "./model.ts";

export const UploadStatus = Schema.TaggedUnion({
  Uploading: {},
  Done: { ref: Schema.String },
  Failed: { reason: Schema.String },
});

/** One file in the upload dialog. The `File` itself stays in a Command, never in the Model. */
export const UploadEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  size: Schema.Number,
  status: UploadStatus,
});
export type UploadEntry = typeof UploadEntry.Type;

export const ViewerTab = Schema.Literals(["details", "transcript"]);
export type ViewerTab = typeof ViewerTab.Type;

/** What the player may run at: the choices of the speed selector. */
export const SPEEDS: ReadonlyArray<number> = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** The zoom steps of the image viewer, in percent. */
export const ZOOMS: ReadonlyArray<number> = [100, 150, 200, 300];

export const UndoAction = Schema.Literals(["archive", "unarchive"]);
export type UndoAction = typeof UndoAction.Type;

/**
 * One archive or unarchive that its toast can undo. `toastId` names that toast. `drafts` and
 * `order` are what the change took off the page and the order of the page it left, so Undo puts
 * the rows back at once.
 */
export const UndoEntry = Schema.Struct({
  toastId: Schema.String,
  ids: Schema.Array(Schema.String),
  action: UndoAction,
  /** The query the change was made on: only that page can take the drafts back at once. */
  path: Schema.String,
  drafts: Schema.Array(Draft),
  order: Schema.Array(Schema.String),
});
export type UndoEntry = typeof UndoEntry.Type;

/**
 * The link a create just made. An encrypted link's URL holds its key: it lives in memory only and
 * is shown once. `copied` stays true once the person copied it.
 */
export const PublicBanner = Schema.Struct({
  mode: Schema.Literals(["e2ee", "public"]),
  url: Schema.String,
  shareId: Schema.String,
  copied: Schema.Boolean,
  passphrase: Schema.Boolean,
});
export type PublicBanner = typeof PublicBanner.Type;

export const ComposerMode = Schema.Literals(["", "e2ee", "public"]);
export type ComposerMode = typeof ComposerMode.Type;

/** The last server-confirmed query fields, restored if an optimistic requery fails. */
export const ConfirmedQuery = Schema.Struct({
  view: ViewName,
  q: Schema.String,
  sort: SortName,
  direction: Direction,
  group: GroupName,
  tag: Schema.String,
  repo: Schema.String,
  page: Schema.Number,
});
export type ConfirmedQuery = typeof ConfirmedQuery.Type;

export const Model = Schema.Struct({
  data: DashboardData,
  confirmedQuery: Schema.NullOr(ConfirmedQuery),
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
  // Internet links
  /** The share panel tab: `tailnet` or `internet`. */
  shareTab: Schema.String,
  /** The open composer, or "". */
  composer: ComposerMode,
  publicHost: Schema.String,
  publicTtl: Schema.String,
  /** The optional passphrase. It is sent once and never kept after a create. */
  passphrase: Schema.String,
  showPassphrase: Schema.Boolean,
  publicSlug: Schema.String,
  publicReplace: Schema.Boolean,
  /** The public-page acknowledgement. A public create needs it. */
  publicAck: Schema.Boolean,
  publicBusy: Schema.Boolean,
  /** The findings of the last blocked create, and the mode it tried. */
  findings: Schema.Array(ScanFindingRow),
  findingsMode: ComposerMode,
  /** The person reviewed the topology findings and still wants an encrypted link. */
  topoAck: Schema.Boolean,
  banner: Schema.NullOr(PublicBanner),
  /** The share whose revoke asks for confirmation, or "". */
  revokeConfirm: Schema.String,
  /** Shares with a revoke in flight. */
  revoking: Schema.Array(Schema.String),
  publicError: Schema.String,
  // Dashboard of files
  layout: Layout,
  uploadOpen: Schema.Boolean,
  uploads: Schema.Array(UploadEntry),
  /** Counts picked files, so each upload gets its own id. */
  uploadSeq: Schema.Number,
  /** The deleted draft whose "delete forever" asks for a second press, or "". */
  purgeConfirm: Schema.String,
  // Viewer
  /** The viewer's live copy: tag, pipeline and manifest changes land here first. */
  viewer: Schema.NullOr(ViewerData),
  viewerTab: ViewerTab,
  /** The player's speed. */
  speed: Schema.Number,
  /** The image zoom in percent. */
  zoom: Schema.Number,
  /** The manifest page shown, from 0. */
  filesPage: Schema.Number,
  filesLoading: Schema.Boolean,
  /** The offset of the file-list request that failed, or -1 when none did: what "Try again" asks for. */
  filesFailedAt: Schema.Number,
  reindexing: Schema.Boolean,
  /** The live site frame: waiting for it, shown, or given up (the screenshot shows instead). */
  siteState: Schema.Literals(["loading", "ready", "failed"]),
  /** The drafts whose card image failed to load: their cards show the text fallback. */
  brokenImages: Schema.Array(Schema.String),
});
export type Model = typeof Model.Type;

/** What a posted change needs once the server accepts it. */
export const Refresh = Schema.Literals(["none", "fill", "reload"]);
export type Refresh = typeof Refresh.Type;

/** A browser `File`. It never reaches the Model, so it never has to encode. */
const BrowserFile = Schema.instanceOf(File);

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
  SubmittedSearch: {},
  /** Page `page` of the open query, from 1. */
  ChosePage: { page: Schema.Number },
  /** Back or Forward landed on `path`. */
  Popped: { path: Schema.String },
  /**
   * The answer for the request `path`. It applies only while that query is still open. A
   * `background` one is a quiet refresh: it also waits for no change to come after the fetch began
   * (`epoch`).
   */
  LoadedDashboard: {
    data: DashboardData,
    path: Schema.String,
    /** The page path for the address bar, set only if the answer still matches the open query. */
    url: Schema.String,
    nav: Schema.Literals(["push", "replace", "none"]),
    background: Schema.Boolean,
    epoch: Schema.Number,
  },
  /** A query failed: put back the last confirmed query and clear loading. `path` names the query. */
  FailedQuery: { message: Schema.String, path: Schema.String },
  FailedRequest: { message: Schema.String },
  /** A card image did not load. */
  ImageFailed: { draftId: Schema.String },
  /** The pointer or focus is on a tab: fetch its page ahead of the click. */
  PrefetchView: { view: ViewName },
  /** The pointer or focus is on Previous or Next: fetch that page ahead of the click. */
  PrefetchPage: { page: Schema.Number },
  // Rows
  ToggledStar: { id: Schema.String },
  ToggledSelect: { id: Schema.String, checked: Schema.Boolean },
  ClearedSelection: {},
  RequestedArchive: { ids: Schema.Array(Schema.String) },
  RequestedUnarchive: { ids: Schema.Array(Schema.String) },
  /** Undo the change behind the toast `toastId`. */
  Undid: { toastId: Schema.String },
  /**
   * A change was posted. `refresh` says what a good answer needs: nothing, a refill of a short page,
   * or a fetch of the page. `previous` is the page before the change, put back when it failed.
   */
  FinishedPost: {
    ok: Schema.Boolean,
    refresh: Refresh,
    previous: Schema.NullOr(DashboardData),
  },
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
  // Internet links
  ChoseShareTab: { value: Schema.String },
  OpenedComposer: { mode: ComposerMode },
  ClosedComposer: {},
  ChosePublicHost: { host: Schema.String },
  ChosePublicTtl: { ttl: Schema.String },
  EditedPassphrase: { value: Schema.String },
  ToggledPassphrase: {},
  EditedSlug: { value: Schema.String },
  ToggledReplace: { checked: Schema.Boolean },
  ToggledPublicAck: { checked: Schema.Boolean },
  ToggledTopoAck: { checked: Schema.Boolean },
  SubmittedPublic: {},
  StartedPublicJob: { jobId: Schema.String, kind: Schema.String, shareId: Schema.String },
  FinishedPublicJob: {
    kind: Schema.String,
    ok: Schema.Boolean,
    shareId: Schema.String,
    share: Schema.NullOr(PublicShareRow),
    oneTimeUrl: Schema.String,
    error: Schema.String,
  },
  BlockedPublic: { findings: Schema.Array(ScanFindingRow), message: Schema.String },
  FailedPublic: { message: Schema.String, shareId: Schema.String },
  SelectedBannerUrl: {},
  DismissedBanner: {},
  AskedRevoke: { shareId: Schema.String },
  CancelledRevoke: {},
  ConfirmedRevoke: { shareId: Schema.String },
  LoadedPublic: { publicSharing: PublicSharing },
  // Connect
  ChoseConnectTab: { value: Schema.String },
  // Dashboard of files
  ChoseLayout: { layout: Layout },
  SetUpload: { open: Schema.Boolean },
  PickedFiles: { files: Schema.Array(BrowserFile) },
  RejectedFiles: { message: Schema.String },
  UploadedFile: { id: Schema.String, ok: Schema.Boolean, message: Schema.String },
  ClearedUploads: {},
  /** A timer tick while the pipeline works: fetch the rows again, quietly. */
  RefreshTick: {},
  SiteLoaded: {},
  SiteFailed: {},
  RetriedSite: {},
  RestoredDraft: { id: Schema.String },
  TrashedDraft: { id: Schema.String },
  AskedPurge: { id: Schema.String },
  CancelledPurge: {},
  ConfirmedPurge: { id: Schema.String },
  // Viewer
  ChoseViewerTab: { tab: ViewerTab },
  ChoseSpeed: { speed: Schema.Number },
  SetZoom: { zoom: Schema.Number },
  ChoseFilesPage: { page: Schema.Number },
  LoadedFiles: {
    offset: Schema.Number,
    files: Schema.Array(ManifestEntry),
    total: Schema.Number,
  },
  FailedFiles: { offset: Schema.Number },
  RetriedFiles: {},
  Reindex: {},
  Reindexed: { ok: Schema.Boolean },
  /** The pipeline of the open file moved: what the page fetched while it was working. */
  LoadedPipeline: {
    status: Schema.String,
    done: Schema.Number,
    total: Schema.Number,
    autoSummary: Schema.String,
    transcript: Schema.String,
    posterUrl: Schema.String,
    shotUrl: Schema.String,
  },
  /** The status read was refused or the file is gone (403, 404): stop asking. */
  LostPipeline: {},
  FinishedViewer: { ok: Schema.Boolean, previous: ViewerData },
});
export type Msg = typeof Msg.Type;
