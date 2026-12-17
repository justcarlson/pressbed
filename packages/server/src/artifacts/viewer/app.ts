/// <reference lib="dom" />
/**
 * `ViewerApp`: the chrome around one artifact: top bar, version filmstrip and the docked inspector
 * with Comments and the owner's Agent Chat. The server draws it from props alone; the browser
 * hydrates it and a mount hands it the controller's snapshots. The sandboxed frame is not part of
 * it: the page keeps that iframe as a sibling, so the chrome can never reach into the frame.
 */
import { Effect, Queue, Schema } from "effect";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  Avatar,
  Badge,
  Button,
  Icon,
  IconButton,
  IconLinkButton,
  Kbd,
  PbPopover,
  PbTabs,
} from "../../design-system/index.ts";
import type { Controller } from "./controller.ts";
import {
  type CommentRow,
  NO_ORDER,
  Order,
  Snapshot,
  ViewerProps,
  initialSnapshot,
  typeLabel,
} from "./model.ts";

// ---- the controller slot -----------------------------------------------------------------------

let current: Controller | undefined;

/** The browser entry gives the controller to the mount before it hydrates the page. */
export const provideController = (controller: Controller | undefined): void => {
  current = controller;
};

/** Reports each snapshot and runs each new order. A render with a new `seq` is one new press. */
export const AttachViewer = Mount.makeStream(
  "AttachViewer",
  { args: { order: Order } },
  (_node: HTMLElement, _args, changes) =>
    Stream.callback<Snapshot>(
      Effect.fnUntraced(function* attach(queue) {
        const controller = current;
        if (controller === undefined) {
          return;
        }
        Queue.offerUnsafe(queue, controller.snapshot());
        const stop = controller.subscribe(() => Queue.offerUnsafe(queue, controller.snapshot()));
        let handled = 0;
        yield* Stream.runForEach(changes, ({ order }) =>
          Effect.sync(() => {
            if (order.seq > handled) {
              handled = order.seq;
              controller.act(order);
            }
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.addFinalizer(() => Effect.sync(stop));
      }),
    ),
);

// ---- messages and model ------------------------------------------------------------------------

export const ViewerMessage = UiSchema.TaggedEnum({
  Reported: { snap: Snapshot },
  Menu: { name: Schema.String, open: Schema.Boolean },
  Rail: { name: Schema.String },
  Tab: { name: Schema.String },
  CloseRail: {},
  AskRestore: { n: Schema.Number },
  CancelRestore: {},
  Do: { kind: Schema.String, arg: Schema.String },
  Visibility: { value: Schema.String },
  EditTitle: { value: Schema.String },
  CommitTitle: {},
  CommentDraft: { value: Schema.String },
  SendComment: {},
  ReplyTo: { id: Schema.String },
  ReplyDraft: { value: Schema.String },
  SendReply: {},
  Resolve: { id: Schema.String, reopen: Schema.Boolean },
  ChatDraft: { value: Schema.String },
  SendChat: {},
  Ignored: {},
});
type Msg = typeof ViewerMessage.Type;

const ViewerModel = Schema.Struct({
  snap: Snapshot,
  order: Order,
  /** `""`, `comments` or `chat`. */
  rail: Schema.String,
  /** The open popover: `""`, `versions`, `save` or `share`. */
  menu: Schema.String,
  /** The version that waits for a restore confirm, or `0`. */
  confirm: Schema.Number,
  editing: Schema.Boolean,
  titleDraft: Schema.String,
  commentDraft: Schema.String,
  replyTo: Schema.String,
  replyDraft: Schema.String,
  chatDraft: Schema.String,
});

const MENU_CLOSED = "";

export const ViewerApp = Html.component({
  name: "ViewerApp",
  props: ViewerProps,
  model: ViewerModel,
  message: ViewerMessage,
}).make({
  init: ($) => ({
    snap: initialSnapshot($.props),
    order: NO_ORDER,
    rail: "",
    menu: MENU_CLOSED,
    confirm: 0,
    editing: false,
    titleDraft: "",
    commentDraft: "",
    replyTo: "",
    replyDraft: "",
    chatDraft: "",
  }),
  update: {
    Ignored: ($) => $.model,
    Reported: ($, { snap }) => $.evolve({ snap }),
    Menu: ($, { name, open }) =>
      $.evolve({ menu: open ? name : $.model.menu === name ? MENU_CLOSED : $.model.menu }),
    Rail: ($, { name }) => $.evolve({ rail: $.model.rail === name ? "" : name, menu: MENU_CLOSED }),
    Tab: ($, { name }) => $.evolve({ rail: name }),
    CloseRail: ($) => $.evolve({ rail: "" }),
    AskRestore: ($, { n }) => $.evolve({ confirm: n }),
    CancelRestore: ($) => $.evolve({ confirm: 0 }),
    Do: ($, { kind, arg }) =>
      $.evolve({
        menu: MENU_CLOSED,
        confirm: 0,
        order: { seq: $.model.order.seq + 1, kind, arg, text: "" },
      }),
    Visibility: ($, { value }) =>
      $.evolve({
        order: { seq: $.model.order.seq + 1, kind: "visibility", arg: value, text: "" },
      }),
    EditTitle: ($, { value }) => $.evolve({ editing: true, titleDraft: value }),
    CommitTitle: ($) =>
      $.model.editing
        ? $.evolve({
            editing: false,
            order: {
              seq: $.model.order.seq + 1,
              kind: "rename",
              arg: "",
              text: $.model.titleDraft,
            },
          })
        : $.model,
    CommentDraft: ($, { value }) => $.evolve({ commentDraft: value }),
    SendComment: ($) =>
      $.model.commentDraft.trim() === ""
        ? $.model
        : $.evolve({
            commentDraft: "",
            order: {
              seq: $.model.order.seq + 1,
              kind: "comment",
              arg: "",
              text: $.model.commentDraft.trim(),
            },
          }),
    ReplyTo: ($, { id }) => $.evolve({ replyTo: $.model.replyTo === id ? "" : id, replyDraft: "" }),
    ReplyDraft: ($, { value }) => $.evolve({ replyDraft: value }),
    SendReply: ($) =>
      $.model.replyDraft.trim() === "" || $.model.replyTo === ""
        ? $.model
        : $.evolve({
            replyDraft: "",
            replyTo: "",
            order: {
              seq: $.model.order.seq + 1,
              kind: "reply",
              arg: $.model.replyTo,
              text: $.model.replyDraft.trim(),
            },
          }),
    Resolve: ($, { id, reopen }) =>
      $.evolve({
        order: {
          seq: $.model.order.seq + 1,
          kind: "resolve",
          arg: id,
          text: reopen ? "reopen" : "resolve",
        },
      }),
    ChatDraft: ($, { value }) => $.evolve({ chatDraft: value }),
    SendChat: ($) =>
      $.model.chatDraft.trim() === ""
        ? $.model
        : $.evolve({
            chatDraft: "",
            order: {
              seq: $.model.order.seq + 1,
              kind: "chatSend",
              arg: "",
              text: $.model.chatDraft.trim(),
            },
          }),
  },
  view: (h, model) => {
    const props = h.props;
    const snap = model.snap;
    const live = snap.head;
    const base = `/f/${encodeURIComponent(props.ref)}`;
    const pinned = props.pinned;
    const press = (kind: string, arg = ""): Msg => ViewerMessage.Do({ kind, arg });
    const openComments = snap.comments.filter((row) => !row.resolved).length;
    const tickNumbers = Array.from({ length: Math.max(live, 0) }, (_, index) => index + 1);
    const noteOf = (n: number): string => snap.versions.find((row) => row.n === n)?.msg ?? "";
    const hrefOf = (n: number): string => (n === live ? base : `${base}?v=${n}`);

    // ---- top bar ----
    const titleField =
      props.canEdit && pinned === 0
        ? h.input
            .class("vtitle vtitle-input")
            .attrs({ type: "text", "aria-label": "Title", maxlength: "120", spellcheck: "false" })
            .value(model.editing ? model.titleDraft : snap.title)
            .on("input", ({ value }) => ViewerMessage.EditTitle({ value }))
            .on("blur", ViewerMessage.CommitTitle())
            .on(
              "keydown",
              ({ key }) => (key === "Enter" ? ViewerMessage.CommitTitle() : undefined),
              {
                preventDefault: true,
              },
            )
        : h.h1.class("vtitle").children(snap.title);

    const versionRow = (n: number) =>
      h.li
        .key(`v${n}`)
        .class("vrow")
        .attr("data-live", n === live ? "true" : undefined)
        .children(
          h.a
            .class("vrow-link")
            .attrs({ href: hrefOf(n), "aria-current": n === (pinned || live) ? "true" : undefined })
            .children(
              h.span.class("vrow-n").children(`v${n}`),
              h.span.class("vrow-note").children(noteOf(n) === "" ? "No change note" : noteOf(n)),
            ),
          props.canEdit && n !== live
            ? model.confirm === n
              ? h.span.class("vconfirm").children(
                  h.span.children(`Restore v${n} as v${live + 1} live?`),
                  Button(h, {
                    size: "sm",
                    variant: "primary",
                    onPress: press("restore", String(n)),
                  }).children("Restore"),
                  Button(h, {
                    size: "sm",
                    variant: "ghost",
                    onPress: ViewerMessage.CancelRestore(),
                  }).children("Cancel"),
                )
              : Button(h, {
                  size: "sm",
                  variant: "ghost",
                  onPress: ViewerMessage.AskRestore({ n }),
                })
                  .attr("aria-label", `Restore v${n}`)
                  .children("Restore")
            : false,
        );

    const versionsMenu = PbPopover(h, {
      key: "versions",
      open: model.menu === "versions",
      trigger: pinned > 0 ? `v${pinned}` : `v${live}`,
      triggerContent: [
        Icon(h, "clock"),
        h.span.class("vlabel").children(pinned > 0 ? `v${pinned}` : `v${live}`),
      ],
      triggerClass: "vaction",
      triggerLabel: "Versions",
      popupClass: "vmenu vmenu-versions",
      align: "start",
      belowHeader: true,
      onOpenChange: (open) => ViewerMessage.Menu({ name: "versions", open }),
      children: [
        h.ol
          .class("vlist")
          .attr("aria-label", "Versions")
          .children([...tickNumbers].reverse().map(versionRow)),
      ],
    });

    const who = h.div
      .class("who")
      .attr("aria-label", "People here now")
      .children(
        snap.presence.slice(0, 4).map((name) => h.span.key(name).children(Avatar(h, { name }))),
        snap.presence.length > 4
          ? h.span.class("who-more").children(`+${snap.presence.length - 4}`)
          : false,
      );

    const menuButton = (label: string, kind: string, busyKey: string) =>
      Button(h, {
        variant: "ghost",
        loading: snap.busy === busyKey,
        onPress: press(kind),
      }).children(label);

    const saveMenu = PbPopover(h, {
      key: "save",
      open: model.menu === "save",
      trigger: "Save",
      triggerContent: [Icon(h, "download"), h.span.class("vlabel").children("Save")],
      triggerClass: "vaction",
      triggerLabel: "Save",
      popupClass: "vmenu",
      align: "end",
      belowHeader: true,
      onOpenChange: (open) => ViewerMessage.Menu({ name: "save", open }),
      children: [
        h.div
          .class("vmenu-list")
          .children(
            menuButton("PNG image (2×)", "saveImage", "image"),
            menuButton("PDF document", "savePdf", "pdf"),
            menuButton("HTML file", "saveHtml", "html"),
            menuButton("Print", "print", "print"),
          ),
      ],
    });

    const visibilityButton = (value: string, label: string) =>
      Button(h, {
        variant: props.visibility === value ? "primary" : "ghost",
        size: "sm",
        onPress: ViewerMessage.Visibility({ value }),
      })
        .attr("aria-pressed", props.visibility === value ? "true" : "false")
        .children(label);

    const shareMenu = PbPopover(h, {
      key: "share",
      open: model.menu === "share",
      trigger: "Share",
      triggerContent: [Icon(h, "share"), h.span.class("vlabel").children("Share")],
      triggerClass: "vaction",
      triggerLabel: "Export and share",
      popupClass: "vmenu",
      align: "end",
      belowHeader: true,
      onOpenChange: (open) => ViewerMessage.Menu({ name: "share", open }),
      children: [
        h.div.class("vmenu-list").children(
          h.a
            .class("pb-button")
            .attrs({
              href: `${base}/archive`,
              "data-variant": "ghost",
              "data-size": "md",
              download: "",
            })
            .children("Download archive (ZIP)"),
          props.isOwner
            ? h.div.class("vmenu-group").children(
                h.span.class("vmenu-label").children("Who can open it"),
                h.div
                  .class("vseg")
                  .children(
                    visibilityButton("private", "Private"),
                    visibilityButton("workspace", "Workspace"),
                    visibilityButton("authenticated", "Signed in"),
                  ),
                h.a
                  .class("pb-button")
                  .attrs({
                    href: `/dashboard/drafts/${encodeURIComponent(props.ref)}/share`,
                    "data-variant": "ghost",
                    "data-size": "md",
                  })
                  .children("Manage people and roles"),
              )
            : false,
        ),
      ],
    });

    const toggle = (name: string, label: string, icon: "fileText" | "terminal", count: number) =>
      Button(h, {
        variant: model.rail === name ? "secondary" : "ghost",
        onPress: ViewerMessage.Rail({ name }),
      })
        .class("vaction", "vtoggle")
        .attrs({
          "aria-pressed": model.rail === name ? "true" : "false",
          "aria-label": count > 0 ? `${label}, ${count} open` : label,
          title: label,
        })
        .children(
          Icon(h, icon),
          h.span.class("vlabel").children(label),
          count > 0 ? Badge(h, { tone: "accent" }).children(String(count)) : false,
        );

    const bar = h.header
      .class("vbar")
      .attr("data-fs", snap.fullscreen ? "true" : undefined)
      .children(
        h.div.class("vband vband-a").children(
          IconLinkButton(h, {
            href: "/artifacts",
            icon: "arrowLeft",
            label: "Back to artifacts",
          }),
          h.span.class("vtype").children(typeLabel(props.type)),
          titleField,
          props.isOwner ? h.span.class("vowner").children("Owner") : false,
        ),
        h.div.class("vband vband-b").children(
          versionsMenu,
          who,
          saveMenu,
          shareMenu,
          toggle("comments", "Comments", "fileText", openComments),
          props.isOwner ? toggle("chat", "Agent chat", "terminal", 0) : false,
          IconButton(h, {
            icon: "grid",
            label: "Fullscreen",
            onPress: press("fullscreen"),
          }).class("vaction", "vfs"),
        ),
      );

    // ---- notices ----
    const notices = h.div
      .class("vnotes")
      .attr("data-fs", snap.fullscreen ? "true" : undefined)
      .children(
        pinned > 0
          ? h.div
              .class("vbanner")
              .attr("role", "status")
              .children(
                h.span.children(
                  `Viewing v${pinned} · read-only snapshot. Comments and chats stay current.`,
                ),
                h.a.class("vbanner-link").attr("href", base).children("Back to live"),
                props.canEdit
                  ? model.confirm === pinned
                    ? h.span.class("vconfirm").children(
                        h.span.children(`Restore v${pinned} as v${live + 1} live?`),
                        Button(h, {
                          size: "sm",
                          variant: "primary",
                          onPress: press("restore", String(pinned)),
                        }).children("Restore"),
                        Button(h, {
                          size: "sm",
                          variant: "ghost",
                          onPress: ViewerMessage.CancelRestore(),
                        }).children("Cancel"),
                      )
                    : Button(h, {
                        size: "sm",
                        variant: "secondary",
                        onPress: ViewerMessage.AskRestore({ n: pinned }),
                      }).children(`Restore v${pinned}`)
                  : false,
              )
          : false,
        snap.link === ""
          ? false
          : h.div
              .class("linkbar")
              .attr("role", "status")
              .children(
                h.span.children("This page wants to open a link:"),
                h.a
                  .attrs({ href: snap.link, target: "_blank", rel: "noopener noreferrer" })
                  .children(snap.link),
                Button(h, { size: "sm", variant: "ghost", onPress: press("dismissLink") }).children(
                  "Dismiss",
                ),
              ),
        snap.note === ""
          ? false
          : h.div
              .class(snap.closed ? "vnote vnote-closed" : "vnote")
              .attr("role", snap.closed ? "alert" : "status")
              .children(
                h.span.children(snap.note),
                snap.closed
                  ? false
                  : Button(h, {
                      size: "sm",
                      variant: "ghost",
                      onPress: press("dismissNote"),
                    }).children("Dismiss"),
              ),
      );

    // ---- filmstrip ----
    const film = h.nav
      .class("vfilm")
      .attr("aria-label", "Versions")
      .attr("data-fs", snap.fullscreen ? "true" : undefined)
      .children(
        tickNumbers.map((n) =>
          h.a
            .key(`t${n}`)
            .class("vtick")
            .attrs({
              href: hrefOf(n),
              title: noteOf(n) === "" ? `v${n}` : `v${n}: ${noteOf(n)}`,
              "aria-label": `Version ${n}${n === live ? " (live)" : ""}`,
              "data-live": n === live ? "true" : undefined,
              "data-selected": (pinned || live) === n ? "true" : undefined,
              "aria-current": (pinned || live) === n ? "true" : undefined,
            })
            .children(`v${n}`),
        ),
      );

    // ---- comments ----
    const commentCard = (row: CommentRow) => {
      const agentState =
        row.agent === "requested"
          ? Badge(h, { tone: "warning" }).children("Requested")
          : row.agent === "delivered"
            ? Badge(h, { tone: "success" }).children("Delivered")
            : row.agent === "failed"
              ? Badge(h, { tone: "destructive" }).children("Failed")
              : false;
      const agentLabel =
        row.agent === "requested" ? "Resend" : row.agent === "failed" ? "Retry" : "Send to agent";
      return h.li
        .key(row.id)
        .class("vc")
        .attrs({ "data-resolved": row.resolved ? "true" : "false", "data-id": row.id })
        .children(
          row.quote === ""
            ? false
            : h.button
                .class("vquote")
                .attrs({ type: "button", "aria-label": `Show the spot: ${row.quote}` })
                .on("click", press("show", row.id))
                .children(row.quote),
          h.ul
            .class("vmsgs")
            .children(
              row.msgs.map((msg, index) =>
                h.li
                  .key(`${row.id}:${index}`)
                  .children(
                    h.strong.children(msg.by),
                    h.span.class("vtime").children(msg.time),
                    h.p.children(msg.text),
                  ),
              ),
            ),
          h.div.class("vc-actions").children(
            props.canComment
              ? Button(h, {
                  size: "sm",
                  variant: "ghost",
                  onPress: ViewerMessage.ReplyTo({ id: row.id }),
                }).children("Reply")
              : false,
            props.canComment
              ? Button(h, {
                  size: "sm",
                  variant: "ghost",
                  onPress: ViewerMessage.Resolve({ id: row.id, reopen: row.resolved }),
                }).children(row.resolved ? "Reopen" : "Resolve")
              : false,
            props.canEdit
              ? Button(h, {
                  size: "sm",
                  variant: "ghost",
                  disabled: !snap.subscribed || row.agent === "delivered",
                  onPress: press("agent", row.id),
                })
                  .attr("title", snap.subscribed ? undefined : "No agent is online to take this.")
                  .children(agentLabel)
              : false,
            agentState,
          ),
          props.canEdit && !snap.subscribed
            ? h.p.class("vhint").children("No agent is subscribed, so nothing can take this yet.")
            : false,
          model.replyTo === row.id
            ? h.div.class("vreply").children(
                h.textarea
                  .attrs({ "aria-label": "Reply", rows: "2", maxlength: "4000" })
                  .value(model.replyDraft)
                  .on("input", ({ value }) => ViewerMessage.ReplyDraft({ value })),
                Button(h, {
                  size: "sm",
                  variant: "primary",
                  onPress: ViewerMessage.SendReply(),
                }).children("Send reply"),
              )
            : false,
        );
    };

    const commentsPanel = h.div.class("vpanel").children(
      props.canComment
        ? h.div.class("vcompose").children(
            snap.anchorQuote === ""
              ? Button(h, {
                  size: "sm",
                  variant: "secondary",
                  disabled: snap.picking,
                  onPress: press("pick"),
                }).children(snap.picking ? "Click a spot in the page…" : "Point at something")
              : h.div.class("vanchor").children(
                  h.span.children(snap.anchorQuote),
                  IconButton(h, {
                    icon: "x",
                    label: "Remove the spot",
                    onPress: press("unpick"),
                  }),
                ),
            h.textarea
              .attrs({
                "aria-label": "New comment",
                rows: "3",
                maxlength: "4000",
                placeholder: "Add a comment",
              })
              .value(model.commentDraft)
              .on("input", ({ value }) => ViewerMessage.CommentDraft({ value }))
              .on(
                "keydown",
                ({ ctrl, key, meta }) =>
                  (ctrl || meta) && key === "Enter" ? ViewerMessage.SendComment() : undefined,
                { preventDefault: true },
              ),
            Button(h, { size: "sm", variant: "primary", onPress: ViewerMessage.SendComment() })
              .attr("aria-label", "Post comment")
              .children("Comment ", Kbd(h).children("⌘↵")),
          )
        : h.p.class("vhint").children("You can read comments. You cannot add one."),
      snap.comments.length === 0
        ? h.p
            .class("vempty")
            .children(snap.commentsReady ? "No comments yet." : "Loading comments…")
        : h.ul.class("vcomments").children(snap.comments.map(commentCard)),
    );

    // ---- owner chat ----
    const lineState = (state: string) =>
      state === "sending"
        ? h.span.class("vstate").children("Sending…")
        : state === "delivered"
          ? h.span.class("vstate vstate-ok").children("Delivered")
          : state === "failed"
            ? h.span
                .class("vstate vstate-bad")
                .children(
                  "Not delivered",
                  Button(h, { size: "sm", variant: "ghost", onPress: press("chatRetry") }).children(
                    "Retry",
                  ),
                )
            : false;

    const chatPanel = h.div.class("vpanel").children(
      h.div.class("vchat-top").children(
        h.span
          .class("vmachine")
          .attr("data-online", snap.machines.length > 0 ? "true" : "false")
          .children(
            snap.machines.length > 0
              ? `Agent online: ${snap.machines[0]}`
              : "No agent machine is online",
          ),
        Button(h, { size: "sm", variant: "secondary", onPress: press("chatNew") }).children(
          "+ New session",
        ),
      ),
      snap.chats.length > 0
        ? h.ul
            .class("vsessions")
            .attr("aria-label", "Sessions")
            .children(
              snap.chats.map((chat) =>
                h.li.key(chat.sid).children(
                  Button(h, {
                    size: "sm",
                    variant: snap.chatOpen === chat.sid ? "secondary" : "ghost",
                    onPress: press("chatOpen", chat.sid),
                  })
                    .attr("aria-pressed", snap.chatOpen === chat.sid ? "true" : "false")
                    .children(chat.title),
                ),
              ),
            )
        : false,
      h.ul.class("vlines").children(
        snap.lines.map((line, index) =>
          h.li
            .key(`l${index}`)
            .class(line.agent ? "vline vline-agent" : "vline")
            .children(
              h.strong.children(line.agent ? "Agent" : "You"),
              h.p.children(line.text),
              lineState(line.state),
            ),
        ),
      ),
      snap.chatError === ""
        ? false
        : h.p.class("vhint vhint-bad").attr("role", "alert").children(snap.chatError),
      h.div.class("vcompose").children(
        h.textarea
          .attrs({
            "aria-label": "Message to the agent",
            rows: "3",
            maxlength: "8000",
            placeholder: "Ask the agent",
          })
          .value(model.chatDraft)
          .on("input", ({ value }) => ViewerMessage.ChatDraft({ value }))
          .on(
            "keydown",
            ({ ctrl, key, meta }) =>
              (ctrl || meta) && key === "Enter" ? ViewerMessage.SendChat() : undefined,
            { preventDefault: true },
          ),
        Button(h, {
          size: "sm",
          variant: "primary",
          disabled: snap.chatOpen === "" && snap.machines.length === 0,
          onPress: ViewerMessage.SendChat(),
        }).children("Send ", Kbd(h).children("⌘↵")),
      ),
    );

    // ---- inspector ----
    const tabs = [
      { value: "comments", label: openComments > 0 ? `Comments (${openComments})` : "Comments" },
      ...(props.isOwner ? [{ value: "chat", label: "Agent chat" }] : []),
    ];
    const rail =
      model.rail === "" || (model.rail === "chat" && !props.isOwner)
        ? false
        : h.aside
            .class("pb-inspector")
            .attrs({ "aria-label": "Inspector", "data-fs": snap.fullscreen ? "true" : undefined })
            .children(
              h.div.class("vrail-head").children(
                h.span.class("vgrip").attr("aria-hidden", "true"),
                IconButton(h, {
                  icon: "x",
                  label: "Close inspector",
                  onPress: ViewerMessage.CloseRail(),
                }),
              ),
              PbTabs(h, {
                value: model.rail,
                tabs,
                label: "Inspector",
                onSelect: (name) => ViewerMessage.Tab({ name }),
                children: [model.rail === "chat" ? chatPanel : commentsPanel],
              }),
            );

    const exit = snap.fullscreen
      ? IconButton(h, { icon: "x", label: "Exit fullscreen", onPress: press("fullscreen") }).class(
          "vexit",
        )
      : false;

    return h.div
      .class("vchrome")
      .onMount(
        AttachViewer({ order: model.order }).pipe(
          Mount.map((next) => ViewerMessage.Reported({ snap: next })),
        ),
      )
      .children(bar, notices, film, rail, exit);
  },
});
