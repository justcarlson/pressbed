/**
 * What the viewer chrome knows. `ViewerProps` is the server's answer for one reader: the role is
 * computed there and the page cannot raise it. `Snapshot` is what the browser-side controller
 * learns after the page loads; the component only draws it.
 */
import { Schema } from "effect";

export const ViewerProps = Schema.Struct({
  ref: Schema.String,
  title: Schema.String,
  type: Schema.String,
  /** `owner`, `admin`, `editor`, `interactor`, `commenter`, `viewer`. */
  role: Schema.String,
  head: Schema.Number,
  /** The version on show, or `0` for the live head. */
  pinned: Schema.Number,
  canEdit: Schema.Boolean,
  canComment: Schema.Boolean,
  canInteract: Schema.Boolean,
  isOwner: Schema.Boolean,
  /** The reader's name, for the avatar. Empty for a reader with no name. */
  me: Schema.String,
  visibility: Schema.String,
});
export type ViewerProps = typeof ViewerProps.Type;

export const VersionRow = Schema.Struct({
  n: Schema.Number,
  time: Schema.String,
  by: Schema.String,
  msg: Schema.String,
});
export type VersionRow = typeof VersionRow.Type;

export const Message = Schema.Struct({
  by: Schema.String,
  text: Schema.String,
  time: Schema.String,
});

export const CommentRow = Schema.Struct({
  id: Schema.String,
  resolved: Schema.Boolean,
  agent: Schema.String,
  /** The quoted text of the anchor, when there is one. */
  quote: Schema.String,
  msgs: Schema.Array(Message),
});
export type CommentRow = typeof CommentRow.Type;

export const ChatRow = Schema.Struct({
  sid: Schema.String,
  title: Schema.String,
  host: Schema.String,
  messages: Schema.Number,
});

export const ChatLine = Schema.Struct({
  by: Schema.String,
  text: Schema.String,
  /** `""`, `sending`, `delivered` or `failed`: the state of the last message that the owner sent. */
  state: Schema.String,
  agent: Schema.Boolean,
});

export type ChatLineView = typeof ChatLine.Type;

export const Snapshot = Schema.Struct({
  title: Schema.String,
  head: Schema.Number,
  versions: Schema.Array(VersionRow),
  comments: Schema.Array(CommentRow),
  /** Whether the comment list has loaded at all. */
  commentsReady: Schema.Boolean,
  /** An agent machine is online, so "Send to agent" has someone to reach. */
  subscribed: Schema.Boolean,
  chats: Schema.Array(ChatRow),
  chatOpen: Schema.String,
  chatAgent: Schema.String,
  chatError: Schema.String,
  lines: Schema.Array(ChatLine),
  machines: Schema.Array(Schema.String),
  presence: Schema.Array(Schema.String),
  /** A status line: why something failed, or what just happened. */
  note: Schema.String,
  /** The address of a link that the page asked to open. Empty when no link waits. */
  link: Schema.String,
  closed: Schema.Boolean,
  /** `""`, or the name of the save under way. */
  busy: Schema.String,
  /** A pick is under way in the frame. */
  picking: Schema.Boolean,
  /** The text of a new comment's anchor, once the frame has picked one. */
  anchorQuote: Schema.String,
  fullscreen: Schema.Boolean,
});
export type Snapshot = typeof Snapshot.Type;

export const initialSnapshot = (props: ViewerProps): Snapshot => ({
  title: props.title,
  head: props.head,
  versions: [],
  comments: [],
  commentsReady: false,
  subscribed: false,
  chats: [],
  chatOpen: "",
  chatAgent: "",
  chatError: "",
  lines: [],
  machines: [],
  presence: [],
  note: "",
  link: "",
  closed: false,
  busy: "",
  picking: false,
  anchorQuote: "",
  fullscreen: false,
});

/** One press of the chrome that the controller must act on. `seq` makes each press a new value. */
export const Order = Schema.Struct({
  seq: Schema.Number,
  kind: Schema.String,
  arg: Schema.String,
  text: Schema.String,
});
export type Order = typeof Order.Type;

export const NO_ORDER: Order = { seq: 0, kind: "", arg: "", text: "" };

/** The kind of page, as a short label for the badge. */
export const TYPE_LABELS: Readonly<Record<string, string>> = {
  doc: "Doc",
  sheet: "Sheet",
  design: "Design",
  slides: "Slides",
  whiteboard: "Whiteboard",
};

export const typeLabel = (type: string): string => TYPE_LABELS[type] ?? "Page";
