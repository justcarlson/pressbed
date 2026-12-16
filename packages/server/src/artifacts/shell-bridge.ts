/// <reference lib="dom" />
/**
 * The Artifact Shell script (`artifact.js`). The shell page inlines it under a CSP nonce.
 *
 * It waits for the frame's `hello`. It checks that the sender is the frame's own window and that
 * the nonce matches, once. Then it transfers one `MessagePort` and answers requests on it. A frame
 * that sends any other op, or a bad document path, gets an error and nothing else happens.
 */
import { CAPABILITIES, HELLO, PATH_OPS, PORT, docPathError, isAllowedOp } from "./protocol.ts";

const frame = document.getElementById("pb-frame");
const toast = document.getElementById("pb-toast");

interface Answer {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

const MAX_HEIGHT = 20_000;

const show = (text: string): void => {
  if (toast === null) {
    return;
  }
  toast.textContent = text.slice(0, 200);
  toast.hidden = false;
  window.setTimeout(() => {
    toast.hidden = true;
  }, 3000);
};

const answerFor = (
  target: HTMLIFrameElement,
  me: string,
  op: string,
  args: ReadonlyArray<unknown>,
): Answer => {
  if (!isAllowedOp(op)) {
    return { ok: false, error: "unknown op" };
  }
  if (PATH_OPS.includes(op)) {
    const problem = docPathError(args[0], me === "" ? undefined : me);
    if (problem !== undefined) {
      return { ok: false, error: problem };
    }
  }
  if (op === "sys.caps") {
    return { ok: true, value: Object.keys(CAPABILITIES) };
  }
  if (op === "user.me") {
    return { ok: true, value: { id: me === "" ? null : me } };
  }
  if (op === "resize") {
    const height = Number(args[0]);
    if (!Number.isFinite(height) || height < 0) {
      return { ok: false, error: "bad height" };
    }
    target.style.height = `${Math.min(Math.round(height), MAX_HEIGHT)}px`;
    return { ok: true };
  }
  if (op === "toast") {
    show(String(args[0] ?? ""));
    return { ok: true };
  }
  if (op === "link.open") {
    const url = URL.parse(String(args[0] ?? ""));
    if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
      return { ok: false, error: "bad link" };
    }
    window.open(url.href, "_blank", "noopener,noreferrer");
    return { ok: true };
  }
  // Data, comment and capture ops need the artifact routes. Until they exist they refuse.
  return { ok: false, error: "unavailable" };
};

const RENEW_EVERY_MS = 5 * 60 * 1000;

/** Keep the frame lease alive. The URL is on this page's own origin and the header is custom. */
const keepLeaseAlive = (url: string): void => {
  const timer = window.setInterval(() => {
    void window
      .fetch(url, {
        credentials: "same-origin",
        headers: { "X-Pressbed-Frame": "renew", Accept: "application/json" },
      })
      .then(
        (response) => {
          if (!response.ok || response.redirected) {
            window.clearInterval(timer);
            show("This page was closed. Reload to open it again.");
          }
        },
        () => undefined,
      );
  }, RENEW_EVERY_MS);
};

if (frame instanceof HTMLIFrameElement) {
  const renewUrl = frame.dataset["renew"];
  if (renewUrl !== undefined && renewUrl !== "") {
    keepLeaseAlive(renewUrl);
  }
  let nonce: string | undefined = frame.dataset["nonce"];
  const me = frame.dataset["me"] ?? "";
  window.addEventListener("message", (event: MessageEvent) => {
    const data: unknown = event.data;
    if (
      event.source !== frame.contentWindow ||
      nonce === undefined ||
      typeof data !== "object" ||
      data === null ||
      (data as { type?: unknown }).type !== HELLO ||
      (data as { nonce?: unknown }).nonce !== nonce
    ) {
      return;
    }
    nonce = undefined;
    const channel = new MessageChannel();
    channel.port1.onmessage = (message: MessageEvent) => {
      const request: unknown = message.data;
      if (typeof request !== "object" || request === null) {
        return;
      }
      const { id, op, args } = request as { id?: unknown; op?: unknown; args?: unknown };
      if (typeof id !== "number") {
        return;
      }
      const list = Array.isArray(args) ? (args as ReadonlyArray<unknown>) : [];
      channel.port1.postMessage({ id, ...answerFor(frame, me, String(op), list) });
    };
    frame.contentWindow?.postMessage({ type: PORT }, "*", [channel.port2]);
  });
}
