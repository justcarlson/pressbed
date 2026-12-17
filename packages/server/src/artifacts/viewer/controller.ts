/// <reference lib="dom" />
/**
 * The browser side of the viewer. One controller per open page. It owns the frame's port, the
 * lease, the live feed and every call to `/api/a/:ref/*` that the chrome makes, and it hands the
 * component one plain `Snapshot` to draw. The component never talks to the network.
 */
import { Predicate } from "effect";
import { HELLO, PORT, type Push } from "../protocol.ts";
import { type Api, field, isRecord, makeApi, messageOf, numberOf, textOf } from "./api.ts";
import { type WireEvent, watchEvents } from "./events.ts";
import {
  type ChatLineView,
  type Order,
  type Snapshot,
  type ViewerProps,
  initialSnapshot,
} from "./model.ts";
import { makeOps } from "./ops.ts";
import {
  capturePictures,
  download,
  fileName,
  pdfOf,
  readShotRequest,
  type ShotRequest,
} from "./visual.ts";

export const CLOSED_TEXT = "This page was closed. Reload to open it again.";

const RENEW_EVERY_MS = 5 * 60 * 1000;
const RELOAD_DELAY_MS = 150;
const TOAST_MS = 3000;
const MAX_HEIGHT = 20_000;

export interface ControllerOptions {
  readonly props: ViewerProps;
  readonly frame: HTMLIFrameElement;
  readonly toast: HTMLElement | null;
  readonly csrf: string;
  readonly jti: string;
  readonly nonce: string;
  readonly me: string;
  readonly renewUrl: string;
  /** For tests. */
  readonly transport?: typeof window.fetch | undefined;
  readonly open?: ((url: string) => EventSource) | undefined;
}

export interface Controller {
  readonly snapshot: () => Snapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly act: (order: Order) => void;
  readonly dispose: () => void;
}

const rows = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const quoteOf = (anchor: unknown): string => {
  const text = textOf(field(anchor, "text")) ?? textOf(field(anchor, "quote")) ?? "";
  return text.slice(0, 200);
};

const pathOfEvent = (event: WireEvent): string => textOf(field(event.data, "path")) ?? "";

const lineStateOf = (agent: string): string => {
  if (agent === "requested") {
    return "sending";
  }
  return agent === "delivered" || agent === "failed" ? agent : "";
};

export const startController = (options: ControllerOptions): Controller => {
  const { props, frame } = options;
  const api: Api = makeApi({ ref: props.ref, csrf: options.csrf, transport: options.transport });
  const listeners = new Set<() => void>();
  const timers = new Map<string, number>();
  const followed = new Set<string>();
  const anchors = new Map<string, unknown>();
  let state: Snapshot = initialSnapshot(props);
  let port: MessagePort | undefined;
  let nonce: string | undefined = options.nonce === "" ? undefined : options.nonce;
  let pendingAnchor: unknown;
  let disposed = false;

  const set = (patch: Partial<Snapshot>): void => {
    if (disposed) {
      return;
    }
    state = { ...state, ...patch };
    for (const listener of listeners) {
      listener();
    }
  };

  const note = (text: string): void => set({ note: text.slice(0, 200) });

  const push = (message: Push): void => {
    port?.postMessage(message);
  };

  // A version in the past is a read-only snapshot: nothing in it may write.
  const pinnedView = props.pinned > 0;
  const ops = makeOps({
    api,
    me: options.me,
    pinned: props.pinned,
    caps: {
      role: props.role,
      canEdit: props.canEdit && !pinnedView,
      canComment: props.canComment,
      canInteract: props.canInteract && !pinnedView,
      isOwner: props.isOwner,
    },
    hooks: {
      toast: (text) => {
        const node = options.toast;
        if (node === null) {
          return;
        }
        node.textContent = text.slice(0, 200);
        node.hidden = false;
        window.setTimeout(() => {
          node.hidden = true;
        }, TOAST_MS);
      },
      resize: (height) => {
        frame.style.minHeight = `${Math.min(Math.round(height), MAX_HEIGHT)}px`;
      },
      openLink: (url) => set({ link: url }),
      shot: async (request) => {
        const taken = await capturePictures(frame.contentWindow, readShotRequest(request));
        if (!taken.ok) {
          return { ok: false, error: taken.error };
        }
        const pictures = taken.value.map((picture) => ({
          mime: picture.mime,
          bytes: picture.bytes,
        }));
        const first = pictures[0];
        return {
          ok: true,
          value:
            isRecord(request) && Reflect.has(request, "slides") ? { captures: pictures } : first,
        };
      },
      picked: (anchor) => {
        if (field(anchor, "cancelled") === true) {
          set({ picking: false });
          return;
        }
        pendingAnchor = anchor;
        set({ picking: false, anchorQuote: quoteOf(anchor) || "Selected spot" });
      },
      live: () => undefined,
      follow: (path) => {
        followed.add(path);
      },
    },
  });

  // ---- loaders -------------------------------------------------------------------------------

  const loadVersions = async (): Promise<void> => {
    const reply = await api.get("/v");
    if (!reply.ok) {
      return;
    }
    const versions = rows(field(reply.body, "versions"))
      .map((row) => ({
        n: numberOf(field(row, "n")) ?? 0,
        time: textOf(field(row, "time")) ?? "",
        by: textOf(field(row, "by")) ?? "",
        msg: textOf(field(row, "msg")) ?? "",
      }))
      .filter((row) => row.n > 0)
      .sort((a, b) => a.n - b.n);
    set({ versions, head: numberOf(field(reply.body, "head")) ?? state.head });
  };

  const loadComments = async (): Promise<void> => {
    const reply = await api.get("/comments");
    if (!reply.ok) {
      set({ commentsReady: true });
      return;
    }
    anchors.clear();
    const comments = rows(field(reply.body, "comments")).flatMap((row) => {
      const id = textOf(field(row, "id"));
      if (id === undefined) {
        return [];
      }
      const anchor = field(row, "anchor");
      anchors.set(id, anchor);
      return [
        {
          id,
          resolved: field(row, "resolved") === true,
          agent: textOf(field(row, "agent")) ?? "",
          quote: quoteOf(anchor),
          msgs: rows(field(row, "msgs")).map((msg) => ({
            by: textOf(field(msg, "by")) ?? "",
            text: textOf(field(msg, "text")) ?? "",
            time: textOf(field(msg, "time")) ?? "",
          })),
        },
      ];
    });
    set({ comments, commentsReady: true });
  };

  const chatLines = (chat: unknown): ReadonlyArray<ChatLineView> => {
    const messages = rows(field(chat, "msgs"));
    const agent = textOf(field(chat, "agent")) ?? "";
    const lastOwner = messages.reduce<number>(
      (found, msg, index) => (field(msg, "agent") === true ? found : index),
      -1,
    );
    return messages.map((msg, index) => ({
      by: textOf(field(msg, "by")) ?? "",
      text: textOf(field(msg, "text")) ?? "",
      agent: field(msg, "agent") === true,
      state: index === lastOwner ? lineStateOf(agent) : "",
    }));
  };

  const loadChat = async (sid: string): Promise<void> => {
    const path = api.seg("chat", sid);
    if (path === undefined) {
      return;
    }
    const reply = await api.get(path);
    if (!reply.ok) {
      return;
    }
    const chat = field(reply.body, "chat");
    set({
      chatOpen: sid,
      chatAgent: textOf(field(chat, "agent")) ?? "",
      chatError: textOf(field(chat, "error")) ?? "",
      lines: chatLines(chat),
    });
  };

  const loadChats = async (): Promise<void> => {
    if (!props.isOwner) {
      return;
    }
    const reply = await api.get("/chat");
    if (!reply.ok) {
      return;
    }
    const chats = rows(field(reply.body, "chats")).flatMap((row) => {
      const sid = textOf(field(row, "sid"));
      return sid === undefined
        ? []
        : [
            {
              sid,
              title: textOf(field(row, "title")) ?? "Session",
              host: textOf(field(row, "host")) ?? "",
              messages: numberOf(field(row, "messages")) ?? 0,
            },
          ];
    });
    set({ chats });
    const open = state.chatOpen;
    const first = chats[0];
    if (open !== "") {
      await loadChat(open);
    } else if (first !== undefined && state.lines.length === 0) {
      await loadChat(first.sid);
    }
  };

  const loadMachines = async (): Promise<void> => {
    if (!props.canEdit) {
      return;
    }
    const reply = await api.root("GET", "/api/machines");
    const machines = rows(reply.ok ? reply.body : []).flatMap((row) => {
      const host = textOf(field(row, "host"));
      return host === undefined ? [] : [host];
    });
    set({ machines, subscribed: machines.length > 0 });
  };

  const later = (key: string, run: () => Promise<void>): void => {
    const known = timers.get(key);
    if (known !== undefined) {
      window.clearTimeout(known);
    }
    timers.set(
      key,
      window.setTimeout(() => {
        timers.delete(key);
        void run();
      }, RELOAD_DELAY_MS),
    );
  };

  // ---- the lease and the live feed -----------------------------------------------------------

  const close = (): void => {
    feed.close();
    window.clearInterval(renewTimer);
    port?.close();
    port = undefined;
    frame.src = "about:blank";
    set({ closed: true, note: CLOSED_TEXT });
  };

  const renewTimer = window.setInterval(() => {
    if (options.renewUrl === "") {
      return;
    }
    void (options.transport ?? window.fetch.bind(window))(options.renewUrl, {
      credentials: "same-origin",
      headers: { "X-Pressbed-Frame": "renew", Accept: "application/json" },
    }).then(
      (response) => {
        if (!response.ok || response.redirected) {
          close();
        }
      },
      () => undefined,
    );
  }, RENEW_EVERY_MS);

  const onDoc = (event: WireEvent): void => {
    const path = pathOfEvent(event);
    if (path.startsWith("_comments/")) {
      later("comments", loadComments);
      return;
    }
    if (path.startsWith("_chats/")) {
      later("chats", loadChats);
      return;
    }
    const hit = [...followed].some((known) =>
      known.endsWith("/") ? path.startsWith(known) : path === known,
    );
    if (hit) {
      push({
        push: "doc",
        event: {
          path,
          rev: numberOf(field(event.data, "v")) ?? 0,
          deleted: field(event.data, "deleted") === true,
          data: field(event.data, "data"),
        },
      });
    }
  };

  const onEvent = (event: WireEvent): void => {
    if (event.type === "doc") {
      onDoc(event);
      return;
    }
    if (event.type === "here") {
      set({
        presence: rows(event.data).flatMap((who) => (Predicate.isString(who) ? [who] : [])),
      });
      return;
    }
    if (event.type === "version") {
      const head = numberOf(field(event.data, "head")) ?? state.head;
      set({ head, title: textOf(field(event.data, "title")) ?? state.title });
      push({ push: "version", version: head });
      later("versions", loadVersions);
      return;
    }
    if (event.type === "meta") {
      set({ title: textOf(field(event.data, "title")) ?? state.title });
      return;
    }
    if (event.type === "delete") {
      close();
      return;
    }
    // resync: the stream lost its place, so read everything again.
    later("versions", loadVersions);
    later("comments", loadComments);
    later("chats", loadChats);
  };

  const feed = watchEvents({
    ref: props.ref,
    jti: options.jti,
    onEvent,
    onRevoked: close,
    open: options.open,
    transport: options.transport,
  });

  // ---- the frame's port ----------------------------------------------------------------------

  const onMessage = (event: MessageEvent): void => {
    const data: unknown = event.data;
    if (
      event.source !== frame.contentWindow ||
      nonce === undefined ||
      field(data, "type") !== HELLO ||
      field(data, "nonce") !== nonce
    ) {
      return;
    }
    nonce = undefined;
    const channel = new MessageChannel();
    port = channel.port1;
    channel.port1.onmessage = (message: MessageEvent) => {
      const request: unknown = message.data;
      const id = numberOf(field(request, "id"));
      if (id === undefined) {
        return;
      }
      const args = field(request, "args");
      void ops.handle(String(field(request, "op")), Array.isArray(args) ? args : []).then(
        (answer) => port?.postMessage({ id, ...answer }),
        () => port?.postMessage({ id, ok: false, error: "failed" }),
      );
    };
    frame.contentWindow?.postMessage({ type: PORT }, "*", [channel.port2]);
  };
  window.addEventListener("message", onMessage);

  const onFullscreen = (): void => set({ fullscreen: document.fullscreenElement !== null });
  document.addEventListener("fullscreenchange", onFullscreen);

  // ---- orders from the chrome ----------------------------------------------------------------

  const failNote = (action: string, reply: Parameters<typeof messageOf>[0]): void =>
    note(`${action}: ${messageOf(reply)}`);

  const commentPath = (id: string, tail: string): string | undefined =>
    api.seg("comments", id, tail);

  const post = async (
    path: string | undefined,
    json: unknown,
    action: string,
  ): Promise<boolean> => {
    if (path === undefined) {
      note(`${action}: bad path`);
      return false;
    }
    const reply = await api.request("POST", path, { json });
    if (!reply.ok) {
      failNote(action, reply);
    }
    return reply.ok;
  };

  const save = async (kind: "image" | "pdf" | "html"): Promise<void> => {
    set({ busy: kind, note: "" });
    const title = state.title;
    if (kind === "html") {
      const info = await ops.handle("artifact.info", []);
      const files = rows(field(info.value, "files")).flatMap((file) =>
        Predicate.isString(file) ? [file] : [],
      );
      const entry = files.includes("index.html")
        ? "index.html"
        : files.find((file) => file.endsWith(".html"));
      const read = entry === undefined ? undefined : await ops.handle("artifact.read", [entry]);
      if (read?.ok === true && Predicate.isString(read.value)) {
        download(fileName(title, "html"), "text/html", new TextEncoder().encode(read.value));
      } else {
        note("Save failed: no page to save");
      }
      set({ busy: "" });
      return;
    }
    const request: ShotRequest = {
      mime: kind === "pdf" ? "image/jpeg" : "image/png",
      slides: undefined,
    };
    const taken = await capturePictures(frame.contentWindow, request);
    if (!taken.ok) {
      note(`Save failed: ${taken.error}`);
    } else if (kind === "image") {
      const first = taken.value[0];
      if (first !== undefined) {
        download(fileName(title, "png"), first.mime, first.bytes);
      }
    } else {
      const pdf = pdfOf(taken.value);
      if (pdf.ok) {
        download(fileName(title, "pdf"), "application/pdf", pdf.value);
      } else {
        note(`Save failed: ${pdf.error}`);
      }
    }
    set({ busy: "" });
  };

  const handlers: Readonly<Record<string, (order: Order) => void | Promise<void>>> = {
    restore: async (order) => {
      const from = Number(order.arg);
      // `base` is the head this page last saw: a newer head is a conflict, not a silent overwrite.
      if (await post("/v", { from, base: state.head }, "Restore failed")) {
        window.location.assign(`/f/${encodeURIComponent(props.ref)}`);
      }
    },
    rename: async (order) => {
      const title = order.text.trim();
      if (title === "" || title === state.title) {
        return;
      }
      const reply = await api.request("PATCH", "", { json: { title } });
      if (reply.ok) {
        set({ title });
      } else {
        failNote("Rename failed", reply);
      }
    },
    visibility: async (order) => {
      const reply = await api.request("PATCH", "", { json: { visibility: order.arg } });
      note(reply.ok ? `Visibility is now ${order.arg}.` : `Change failed: ${messageOf(reply)}`);
    },
    reply: async (order) => {
      if (await post(commentPath(order.arg, "reply"), { text: order.text }, "Reply failed")) {
        await loadComments();
      }
    },
    resolve: async (order) => {
      const resolved = order.text !== "reopen";
      if (await post(commentPath(order.arg, "resolve"), { resolved }, "Update failed")) {
        await loadComments();
      }
    },
    agent: async (order) => {
      if (await post(commentPath(order.arg, "agent"), {}, "Send failed")) {
        await loadComments();
      }
    },
    comment: async (order) => {
      const body =
        pendingAnchor === undefined
          ? { text: order.text }
          : { text: order.text, anchor: pendingAnchor };
      if (await post("/comments", body, "Comment failed")) {
        pendingAnchor = undefined;
        set({ anchorQuote: "" });
        await loadComments();
      }
    },
    pick: () => {
      set({ picking: true });
      push({ push: "comment-pick" });
    },
    unpick: () => {
      pendingAnchor = undefined;
      set({ picking: false, anchorQuote: "" });
    },
    show: (order) => push({ push: "comment-show", anchor: anchors.get(order.arg) }),
    chatNew: () => set({ chatOpen: "", lines: [], chatAgent: "", chatError: "" }),
    chatOpen: (order) => loadChat(order.arg),
    chatSend: async (order) => {
      const text = order.text.trim();
      if (text === "") {
        return;
      }
      set({ lines: [...state.lines, { by: options.me, text, agent: false, state: "sending" }] });
      const sid = state.chatOpen;
      const host = state.machines[0] ?? "";
      const reply =
        sid === ""
          ? await api.request("POST", "/chat", { json: { host, title: text.slice(0, 60), text } })
          : await api.request("POST", api.seg("chat", sid, "reply") ?? "/chat", { json: { text } });
      if (!reply.ok) {
        set({
          chatError: messageOf(reply),
          lines: state.lines.map((line, index) =>
            index === state.lines.length - 1 ? { ...line, state: "failed" } : line,
          ),
        });
        return;
      }
      const created = textOf(field(field(reply.body, "chat"), "sid"));
      set({ chatError: "" });
      await loadChats();
      if (created !== undefined) {
        await loadChat(created);
      }
    },
    chatRetry: async () => {
      const path = api.seg("chat", state.chatOpen, "retry");
      if (await post(path, {}, "Retry failed")) {
        await loadChat(state.chatOpen);
      }
    },
    saveImage: () => save("image"),
    savePdf: () => save("pdf"),
    saveHtml: () => save("html"),
    print: () => window.print(),
    fullscreen: () => {
      if (document.fullscreenElement !== null) {
        return document.exitFullscreen();
      }
      const stage = document.querySelector(".vw");
      return stage?.requestFullscreen();
    },
    dismissLink: () => set({ link: "" }),
    dismissNote: () => set({ note: "" }),
  };

  void loadVersions();
  void loadComments();
  void loadChats();
  void loadMachines();

  return {
    snapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    act: (order) => {
      const run = handlers[order.kind];
      if (run !== undefined) {
        void Promise.resolve(run(order)).then(undefined, () =>
          note("That did not work. Try again."),
        );
      }
    },
    dispose: () => {
      disposed = true;
      feed.close();
      window.clearInterval(renewTimer);
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      window.removeEventListener("message", onMessage);
      document.removeEventListener("fullscreenchange", onFullscreen);
      port?.close();
    },
  };
};
