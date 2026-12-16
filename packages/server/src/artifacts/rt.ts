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
  HELLO,
  PORT,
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
    const problem = docPathError(args[0]);
    // `users/<me>` paths need the user key, which only the shell knows: let it decide.
    if (problem !== undefined && problem !== "private path") {
      return refuse(problem);
    }
  }
  return send(op, args);
};

const bind = (next: MessagePort) => {
  port = next;
  next.onmessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (!isReply(data)) {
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
  window.parent.postMessage({ type: HELLO, nonce }, "*");
  nonce = undefined;
}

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
      (...args: Array<unknown>) => call(op, args),
    ]),
  );
};

const runtime = Object.freeze({
  use: (name: string) => capability(name),
});

for (const alias of ["pressbed", "canvi", "claude", "easel"] as const) {
  Object.defineProperty(window, alias, { value: runtime, enumerable: false, configurable: false });
}
