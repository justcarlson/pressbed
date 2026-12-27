/// <reference lib="dom" />
/**
 * The artifact runtime, served at `/_/rt.js` and bundled to one browser IIFE.
 *
 * It runs inside the sandboxed frame. It reads the one-time nonce from the URL fragment into
 * memory and never rewrites the URL. It says `hello` to the Artifact Shell, binds the `MessagePort`
 * that the shell sends back, and exposes `window.pressbed.use(cap)` (also as `canvi`, `claude` and
 * `easel`). A page can call only the ops in `protocol.ts`.
 */
import {
  CAPABILITIES,
  COMMENT_PICK,
  COMMENT_SHOW,
  HELLO,
  PORT,
  VERSION_EVENT,
  docPathError,
  isAllowedOp,
  PATH_OPS,
  type AllowedOp,
} from "./protocol.ts";

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface Reply {
  readonly id: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

const isReply = (data: unknown): data is Reply =>
  typeof data === "object" &&
  data !== null &&
  typeof (data as { id?: unknown }).id === "number" &&
  typeof (data as { ok?: unknown }).ok === "boolean";

const nonceOf = (hash: string): string | undefined => {
  const match = /^#n=([A-Za-z0-9_-]{16,64})$/u.exec(hash);
  return match?.[1];
};

// The nonce lives only in memory. The fragment stays in the address, as the shell wrote it.
let nonce = nonceOf(window.location.hash);
let port: MessagePort | undefined;
let counter = 0;
const pending = new Map<number, Pending>();
const queue: Array<() => void> = [];

const send = (op: AllowedOp, args: ReadonlyArray<unknown>): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const deliver = () => {
      const id = ++counter;
      pending.set(id, { resolve, reject });
      port?.postMessage({ id, op, args });
    };
    if (port === undefined) {
      queue.push(deliver);
    } else {
      deliver();
    }
  });

// The runtime API rejects, as a browser API does: the page awaits it inside its own code.
const refuse = (message: string): Promise<never> =>
  new Promise<never>((_resolve, reject) => {
    // oxlint-disable-next-line executor/no-promise-reject -- a page-facing browser promise: it cannot be an Effect
    reject(new window.Error(message));
  });

const call = (op: string, args: ReadonlyArray<unknown>): Promise<unknown> => {
  if (!isAllowedOp(op)) {
    return refuse(`unknown op ${op}`);
  }
  if (PATH_OPS.includes(op)) {
    // A followed prefix ends in `/`: the rest must still be a clean path.
    const first =
      op === "db.subscribe" && typeof args[0] === "string" ? args[0].replace(/\/$/u, "") : args[0];
    const problem = docPathError(first);
    // `users/<me>` paths need the user key, which only the shell knows: let it decide.
    if (problem !== undefined && problem !== "private path") {
      return refuse(problem);
    }
  }
  return send(op, args);
};

// ---- what the shell tells the page, unasked -------------------------------------------------

interface Follower {
  readonly path: string;
  readonly handler: (event: unknown) => void;
}
const followers = new Set<Follower>();

const FLASH_CLASS = "pb-anchor-flash";
const PICK_CLASS = "pb-pick-hover";
const FLASH_MS = 2400;
const TEXT_MAX = 160;

const ensureStyle = (): void => {
  if (document.getElementById("pb-rt-style") !== null) {
    return;
  }
  const style = document.createElement("style");
  style.id = "pb-rt-style";
  style.textContent =
    `.${FLASH_CLASS}{outline:3px solid #f59e0b !important;outline-offset:4px !important}` +
    `.${PICK_CLASS}{outline:2px dashed #f59e0b !important;outline-offset:2px !important;cursor:crosshair !important}`;
  document.head.append(style);
};

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;

const squash = (text: string): string => text.replace(/\s+/gu, " ").trim().slice(0, TEXT_MAX);

/** A short CSS path to one element: an id when it has one, else tags with their position. */
const selectorOf = (element: Element): string => {
  const parts: Array<string> = [];
  let node: Element | null = element;
  while (node !== null && node !== document.body && parts.length < 8) {
    if (node.id !== "" && /^[A-Za-z][\w-]*$/u.test(node.id)) {
      parts.unshift(`#${node.id}`);
      break;
    }
    const tag = node.tagName.toLowerCase();
    const same = node.parentElement
      ? [...node.parentElement.children].filter((sibling) => sibling.tagName === node?.tagName)
      : [];
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
    node = node.parentElement;
  }
  return parts.join(" > ");
};

const findAnchor = (anchor: unknown): Element | undefined => {
  const id = field(anchor, "id");
  if (typeof id === "string" && id !== "") {
    return document.getElementById(id) ?? undefined;
  }
  const selector = field(anchor, "selector");
  if (
    typeof selector === "string" &&
    selector !== "" &&
    CSS.supports(`selector(${selector})`) &&
    document.querySelector(selector) !== null
  ) {
    return document.querySelector(selector) ?? undefined;
  }
  const text = field(anchor, "text");
  if (typeof text !== "string" || text === "") {
    return undefined;
  }
  const needle = squash(text);
  const hits = [...document.body.querySelectorAll("*")].filter((element) =>
    squash(element.textContent ?? "").includes(needle),
  );
  // The deepest element that holds the text is the smallest block around it.
  return hits.at(-1);
};

const flash = (anchor: unknown): void => {
  const element = findAnchor(anchor);
  if (element === undefined) {
    return;
  }
  ensureStyle();
  element.classList.add(FLASH_CLASS);
  element.scrollIntoView({ block: "center", behavior: "smooth" });
  window.setTimeout(() => element.classList.remove(FLASH_CLASS), FLASH_MS);
};

/** The built-in "point at something" picker. A page may cancel the event and pick on its own. */
const startPicker = (): void => {
  ensureStyle();
  let last: Element | undefined;
  const clear = (): void => last?.classList.remove(PICK_CLASS);
  const stop = (): void => {
    clear();
    delete document.documentElement.dataset["pbPicking"];
    document.removeEventListener("mouseover", over, true);
    document.removeEventListener("click", click, true);
    document.removeEventListener("keydown", key, true);
  };
  const over = (event: Event): void => {
    clear();
    last = event.target instanceof Element ? event.target : undefined;
    last?.classList.add(PICK_CLASS);
  };
  const click = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
    const target = event.target instanceof Element ? event.target : undefined;
    stop();
    if (target !== undefined) {
      void call("comment.picked", [
        { selector: selectorOf(target), text: squash(target.textContent ?? "") },
      ]);
    }
  };
  const key = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      stop();
      void call("comment.picked", [{ cancelled: true }]);
    }
  };
  document.addEventListener("mouseover", over, true);
  document.addEventListener("click", click, true);
  document.addEventListener("keydown", key, true);
  document.documentElement.dataset["pbPicking"] = "1";
};

const followsPath = (follower: Follower, path: string): boolean =>
  follower.path.endsWith("/") ? path.startsWith(follower.path) : follower.path === path;

const onPush = (data: unknown): void => {
  const kind = field(data, "push");
  if (kind === "version") {
    const version = field(data, "version");
    if (typeof version === "number") {
      window.dispatchEvent(new CustomEvent(VERSION_EVENT, { detail: { version } }));
    }
  } else if (kind === "doc") {
    const event = field(data, "event");
    const path = field(event, "path");
    if (typeof path === "string") {
      for (const follower of followers) {
        if (followsPath(follower, path)) {
          queueMicrotask(() => follower.handler(event));
        }
      }
    }
  } else if (kind === "comment-pick") {
    if (window.dispatchEvent(new CustomEvent(COMMENT_PICK, { cancelable: true }))) {
      startPicker();
    }
  } else if (kind === "comment-show") {
    const anchor = field(data, "anchor");
    if (
      window.dispatchEvent(new CustomEvent(COMMENT_SHOW, { cancelable: true, detail: { anchor } }))
    ) {
      flash(anchor);
    }
  }
};

let helloTimer: number | undefined;

const bind = (next: MessagePort) => {
  if (helloTimer !== undefined) {
    window.clearTimeout(helloTimer);
    helloTimer = undefined;
  }
  nonce = undefined;
  port = next;
  next.onmessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (!isReply(data)) {
      onPush(data);
      return;
    }
    const waiting = pending.get(data.id);
    pending.delete(data.id);
    if (waiting === undefined) {
      return;
    }
    if (data.ok) {
      waiting.resolve(data.value);
    } else {
      waiting.reject(new window.Error(data.error ?? "failed"));
    }
  };
  for (const deliver of queue.splice(0)) {
    deliver();
  }
};

window.addEventListener("message", (event: MessageEvent) => {
  const data: unknown = event.data;
  if (
    event.source !== window.parent ||
    port !== undefined ||
    typeof data !== "object" ||
    data === null ||
    (data as { type?: unknown }).type !== PORT ||
    event.ports[0] === undefined
  ) {
    return;
  }
  bind(event.ports[0]);
});

if (nonce !== undefined && window.parent !== window) {
  const helloNonce = nonce;
  nonce = undefined;
  const startedAt = Date.now();
  let delay = 20;
  // Retry until the shell binds the port: the iframe can execute before the viewer script registers its listener.
  const sayHello = (): void => {
    if (port !== undefined) {
      return;
    }
    window.parent.postMessage({ type: HELLO, nonce: helloNonce }, "*");
    if (Date.now() - startedAt < 30_000) {
      helloTimer = window.setTimeout(sayHello, delay);
      delay = Math.min(250, delay * 2);
    }
  };
  sayHello();
}

/**
 * `subscribe(path, handler)` follows a path and resolves to a function that stops. Without a
 * handler it only tells the shell, as before.
 */
const subscribe = (args: ReadonlyArray<unknown>): Promise<unknown> => {
  const [path, handler] = args;
  const sent = call("db.subscribe", [path]);
  if (typeof path !== "string" || typeof handler !== "function") {
    return sent;
  }
  return sent.then((value) => {
    const follower: Follower = { path, handler: handler as (event: unknown) => void };
    followers.add(follower);
    return Object.assign(() => followers.delete(follower), { value });
  });
};

/** The object behind `use(cap)`: one function per op that the capability owns. */
const capability = (
  name: string,
): Readonly<Record<string, (...args: Array<unknown>) => Promise<unknown>>> => {
  const ops = CAPABILITIES[name];
  if (ops === undefined) {
    return {};
  }
  return Object.fromEntries(
    ops.map((op) => [
      op.includes(".") ? op.slice(op.indexOf(".") + 1) : "call",
      op === "db.subscribe"
        ? (...args: Array<unknown>) => subscribe(args)
        : (...args: Array<unknown>) => call(op, args),
    ]),
  );
};

const runtime = Object.freeze({
  use: (name: string) => capability(name),
});

for (const alias of ["pressbed", "canvi", "claude", "easel"] as const) {
  Object.defineProperty(window, alias, { value: runtime, enumerable: false, configurable: false });
}
