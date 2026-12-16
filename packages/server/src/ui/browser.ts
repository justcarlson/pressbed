/**
 * `Browser`: everything the management app does to the page outside its own view: fetch, navigate,
 * focus, theme and clipboard. Commands call it, so a test swaps in a fake and the server renders
 * with a no-op copy. Nothing here fails: a failed request is `undefined` or `false`.
 */
import { Context, Effect, Layer, Predicate, Queue } from "effect";
import * as Stream from "effect/Stream";
import { THEME_COLORS, type ShareOutcome, type Theme } from "./model.ts";

/** Elements that act on Enter themselves, so the dashboard's Enter shortcut leaves them alone. */
const INTERACTIVE =
  'a, button, input, select, textarea, summary, [role="button"], [role="menuitem"], [role="checkbox"]';

/** A JSON answer with its HTTP status. `status` is 0 when the request never reached the server. */
export interface DetailedJson {
  readonly ok: boolean;
  readonly status: number;
  readonly data: unknown;
}

/** How long the live-site probe waits before it calls the site down. */
const PROBE_TIMEOUT_MS = 8000;

const FAILED: DetailedJson = { ok: false, status: 0, data: undefined };

/** How one browser upload ended. `message` is the `<ref>` of the new file, or why it failed. */
export interface UploadOutcome {
  readonly ok: boolean;
  readonly message: string;
}

/** The largest file the page hashes and sends itself. A bigger one goes through `pressbed put`. */
export const MAX_BROWSER_UPLOAD = 512 * 1024 * 1024;

const TOO_LARGE = "Too large for the browser. Use pressbed put.";

const hexOf = (buffer: ArrayBuffer): string =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** An error answer's own message, else `fallback`. */
const reasonOf = (data: unknown, fallback: string): string =>
  Predicate.isObject(data) && typeof data["error"] === "string" ? data["error"] : fallback;

/** The JSON body of an answer, or `undefined` when it has none. */
const bodyOf = (response: Response): Promise<unknown> =>
  response.json().then(
    (data: unknown) => data,
    () => undefined,
  );

/**
 * A browser call that may reject, read as `fallback` when it does. `run` gets the signal that the
 * fiber's interruption aborts, so a command that a newer one replaces cancels its request.
 */
const attempt = <A>(run: (signal: AbortSignal) => Promise<A>, fallback: A): Effect.Effect<A> =>
  Effect.tryPromise((signal) => run(signal)).pipe(Effect.orElseSucceed(() => fallback));

const LAYOUT_KEY = "pb_layout";
const YEAR_SECONDS = 31536000;

/** Remember the layout in the browser: storage for the page, a cookie so the server renders it. */
const rememberLayout = (layout: string): Effect.Effect<void> =>
  Effect.sync(() => {
    document.cookie = `${LAYOUT_KEY}=${layout}; Path=/; Max-Age=${YEAR_SECONDS}; SameSite=Lax`;
  }).pipe(
    // Storage can be blocked: the cookie and the saved preference still hold the choice.
    Effect.andThen(Effect.try(() => window.localStorage.setItem(LAYOUT_KEY, layout))),
    Effect.ignore,
  );

/** Run `act` on the element that `selector` names, when it is an HTML element. */
const onElement = (selector: string, act: (element: HTMLElement) => void): void => {
  const element = document.querySelector(selector);
  if (element instanceof HTMLElement) act(element);
};

const nativeShare = (): boolean =>
  typeof navigator !== "undefined" && typeof navigator.share === "function";

/** Warns before the page unloads while an unsaved one-time link is on screen. */
const warnUnload = (event: BeforeUnloadEvent): void => {
  event.preventDefault();
  // Older browsers need a return value to show the prompt.
  event.returnValue = "";
};

const DARK_QUERY = "(prefers-color-scheme: dark)";
const LIGHT_QUERY = "(prefers-color-scheme: light)";

const systemDark = (): MediaQueryList | undefined =>
  typeof window.matchMedia === "function" ? window.matchMedia(DARK_QUERY) : undefined;

/** The one `<meta>` that `selector` names, made if the page lacks it. */
const metaFor = (selector: string, make: (meta: HTMLMetaElement) => void): HTMLMetaElement => {
  const found = document.head.querySelector<HTMLMetaElement>(selector);
  if (found !== null) return found;
  const meta = document.createElement("meta");
  make(meta);
  document.head.append(meta);
  return meta;
};

const clearThemeColorMetas = (): void => {
  for (const existing of document.head.querySelectorAll('meta[name="theme-color"]')) {
    existing.remove();
  }
};

const writeThemeColorMetas = (theme: Theme): void => {
  clearThemeColorMetas();
  const add = (content: string, media?: string): void => {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    if (media !== undefined) meta.media = media;
    meta.content = content;
    document.head.append(meta);
  };
  if (theme === "system") {
    add(THEME_COLORS.light, LIGHT_QUERY);
    add(THEME_COLORS.dark, DARK_QUERY);
  } else {
    // Forced theme: a single media-less theme-color meta inserted after a short blank gap forces
    // iOS 26/27 Mobile Safari to re-sample the Liquid Glass toolbar color live without reload.
    add(THEME_COLORS[theme]);
  }
};

/**
 * Switch every theme-driven part of the browser chrome: `data-theme`, `color-scheme`, the canvas
 * background, and `theme-color` metas (re-inserted after a brief gap so Mobile Safari 26/27
 * commits the new Liquid Glass chrome bleed live without pull-to-refresh).
 */
const syncThemeChrome = (theme: Theme, schedule: (fn: () => void) => void): void => {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset["theme"];
  else root.dataset["theme"] = theme;
  metaFor('meta[name="color-scheme"]', (meta) => {
    meta.name = "color-scheme";
  }).content = theme === "system" ? "light dark" : theme;
  root.style.colorScheme = theme === "system" ? "" : theme;
  const background = theme === "system" ? "" : THEME_COLORS[theme];
  root.style.backgroundColor = background;
  document.body.style.backgroundColor = background;
  clearThemeColorMetas();
  schedule(() => writeThemeColorMetas(theme));
};

export interface BrowserApi {
  /** GET a JSON document, or `undefined` when the request fails. */
  readonly getJson: (path: string) => Effect.Effect<unknown>;
  /** POST to a management route as the signed-in person. `true` when the server accepted it. */
  readonly post: (path: string, csrf: string, body?: unknown) => Effect.Effect<boolean>;
  /** POST JSON and read the JSON answer, or `undefined` when the request fails. */
  readonly postJson: (path: string, csrf: string, body: unknown) => Effect.Effect<unknown>;
  /** GET JSON and keep the status, so a caller can tell a 404 from a network failure. */
  readonly getJsonDetailed: (path: string) => Effect.Effect<DetailedJson>;
  /** POST JSON and keep the status and the body of an error answer. */
  readonly postJsonDetailed: (
    path: string,
    csrf: string,
    body: unknown,
  ) => Effect.Effect<DetailedJson>;
  /**
   * Call the `/api` as the signed-in person: any method, the CSRF token on each, a JSON body when
   * `body` is set.
   */
  readonly api: (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    csrf: string,
    body?: unknown,
  ) => Effect.Effect<DetailedJson>;
  /** Hash a file, send the bytes the store lacks, then commit it as a file draft. */
  readonly uploadFile: (file: File, csrf: string) => Effect.Effect<UploadOutcome>;
  /** Turn the browser's "leave page?" prompt on or off. */
  readonly setBeforeUnload: (active: boolean) => Effect.Effect<void>;
  /** Select the text of the element that `selector` names, so a person can copy it by hand. */
  readonly selectText: (selector: string) => Effect.Effect<void>;
  readonly navigate: (href: string) => Effect.Effect<void>;
  /**
   * Ask `url` for its page: `true` when it answers, `false` when the connection is refused, the host
   * is unknown, the request times out or (on this origin) the answer is an error status. A site on
   * another origin sends no CORS headers, so its answer is opaque and its status is not known:
   * any answer counts as up. A framed page fires `load` for the browser's own error page too, so
   * only this tells a live site from a dead one.
   */
  readonly probe: (url: string) => Effect.Effect<boolean>;
  /** Replace the address bar with `path`, without a reload. */
  readonly replaceUrl: (path: string) => Effect.Effect<void>;
  /** Add `path` to the history, without a reload, so Back returns to the page before it. */
  readonly pushUrl?: ((path: string) => Effect.Effect<void>) | undefined;
  /** The paths that Back and Forward land on: `pathname` and `search`, one per `popstate`. */
  readonly popped?: Stream.Stream<string> | undefined;
  /** Keep the dashboard layout in `localStorage` and the `pb_layout` cookie. */
  readonly rememberLayout?: ((layout: string) => Effect.Effect<void>) | undefined;
  readonly focus: (selector: string) => Effect.Effect<void>;
  /** Drop focus from the element that `selector` names, if it is an element. */
  readonly blur?: ((selector: string) => Effect.Effect<void>) | undefined;
  /** Scroll the element that `selector` names into view, if it is not. */
  readonly reveal: (selector: string) => Effect.Effect<void>;
  /** Submit the form that `selector` names, so a real POST leaves the page. */
  readonly submit: (selector: string) => Effect.Effect<void>;
  /** Set `<html data-theme>`, `color-scheme`, the `theme-color` metas and the chrome edge tint. */
  readonly applyTheme: (theme: Theme) => Effect.Effect<void>;
  /** The theme the page shows now: `<html data-theme>`, else the system's. */
  readonly shownTheme: Effect.Effect<"light" | "dark">;
  /** `true` when focus is on a link, button, field or other control that handles Enter. */
  readonly focusHandlesEnter: Effect.Effect<boolean>;
  readonly copy: (text: string) => Effect.Effect<boolean>;
  /** `true` when the browser offers native sharing (`navigator.share`). */
  readonly canShare: Effect.Effect<boolean>;
  /** Open the browser's native share sheet. `AbortError` becomes `"cancelled"`. */
  readonly share: (input: {
    readonly title: string;
    readonly url: string;
  }) => Effect.Effect<ShareOutcome>;
}

export class Browser extends Context.Service<Browser, BrowserApi>()("pressbed/ui/Browser") {
  /** The server renders views only. Every method does nothing. */
  static readonly layerServer = Layer.succeed(
    Browser,
    Browser.of({
      getJson: () => Effect.succeed(undefined),
      post: () => Effect.succeed(false),
      postJson: () => Effect.succeed(undefined),
      getJsonDetailed: () => Effect.succeed(FAILED),
      postJsonDetailed: () => Effect.succeed(FAILED),
      api: () => Effect.succeed(FAILED),
      uploadFile: () => Effect.succeed({ ok: false, message: "Upload is not available here." }),
      setBeforeUnload: () => Effect.void,
      selectText: () => Effect.void,
      navigate: () => Effect.void,
      probe: () => Effect.succeed(true),
      replaceUrl: () => Effect.void,
      focus: () => Effect.void,
      blur: () => Effect.void,
      reveal: () => Effect.void,
      submit: () => Effect.void,
      applyTheme: () => Effect.void,
      shownTheme: Effect.succeed("light"),
      focusHandlesEnter: Effect.succeed(false),
      copy: () => Effect.succeed(false),
      canShare: Effect.succeed(false),
      share: () => Effect.succeed("failed"),
    }),
  );

  /** The real page. `prefix` is the server's base path (empty at the root); it leads every path. */
  static readonly live = (prefix: string): Layer.Layer<Browser> => {
    const at = (path: string): string =>
      !path.startsWith("/") || (prefix !== "" && (path === prefix || path.startsWith(`${prefix}/`)))
        ? path
        : `${prefix}${path}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelTimer = (): void => {
      clearTimeout(timer);
      timer = undefined;
    };
    const scheduleMeta = (fn: () => void): void => {
      cancelTimer();
      timer = setTimeout(() => {
        timer = undefined;
        fn();
      }, 50);
    };
    /** A GET without `csrf`; a POST with it, and a JSON body when `body` is set. */
    const request = (
      path: string,
      signal: AbortSignal,
      csrf?: string,
      body?: unknown,
      cache?: RequestCache,
    ): Promise<Response> =>
      fetch(at(path), {
        signal,
        ...(csrf === undefined ? {} : { method: "POST" }),
        headers: {
          Accept: "application/json",
          ...(csrf === undefined ? {} : { "X-CSRF-Token": csrf }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        credentials: "same-origin",
        ...(cache === undefined ? {} : { cache }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = (send: (signal: AbortSignal) => Promise<Response>): Effect.Effect<unknown> =>
      attempt(async (signal) => {
        const response = await send(signal);
        return response.ok ? bodyOf(response) : undefined;
      }, undefined);
    const detailed = (
      send: (signal: AbortSignal) => Promise<Response>,
    ): Effect.Effect<DetailedJson> =>
      attempt(async (signal) => {
        const response = await send(signal);
        return { ok: response.ok, status: response.status, data: await bodyOf(response) };
      }, FAILED);
    /** An `/api` call: the token on every method, so the session bridge accepts it. */
    const send = (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      csrf: string,
      body?: unknown,
      raw?: Blob,
      signal?: AbortSignal,
    ): Promise<Response> =>
      fetch(at(path), {
        method,
        ...(signal === undefined ? {} : { signal }),
        headers: {
          Accept: "application/json",
          "X-CSRF-Token": csrf,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(raw === undefined
            ? {}
            : { "Content-Type": raw.type === "" ? "application/octet-stream" : raw.type }),
        },
        credentials: "same-origin",
        cache: "no-store",
        ...(raw === undefined
          ? body === undefined
            ? {}
            : { body: JSON.stringify(body) }
          : { body: raw }),
      });
    const upload = async (file: File, csrf: string): Promise<UploadOutcome> => {
      if (file.size > MAX_BROWSER_UPLOAD) return { ok: false, message: TOO_LARGE };
      const sha256 = hexOf(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
      const check = await send("POST", "/api/blobs/check", csrf, {
        blobs: [{ sha256, sizeBytes: file.size }],
      });
      const checked = await bodyOf(check);
      if (!check.ok)
        return { ok: false, message: reasonOf(checked, "The server refused the file.") };
      const missing =
        Predicate.isObject(checked) && Array.isArray(checked["missing"])
          ? checked["missing"].includes(sha256)
          : true;
      if (missing) {
        const put = await send("PUT", `/api/blobs/${sha256}`, csrf, undefined, file);
        if (!put.ok) {
          return {
            ok: false,
            message: put.status === 413 ? TOO_LARGE : reasonOf(await bodyOf(put), "Upload failed."),
          };
        }
      }
      const commit = await send("POST", "/api/files", csrf, {
        sha256,
        filename: file.name,
        title: file.name,
        mimeType: file.type === "" ? undefined : file.type,
      });
      const made = await bodyOf(commit);
      if (!commit.ok) return { ok: false, message: reasonOf(made, "The file did not save.") };
      const draft = Predicate.isObject(made) ? made["draft"] : undefined;
      const slug = Predicate.isObject(draft) ? draft["slug"] : undefined;
      const id = Predicate.isObject(draft) ? draft["draftId"] : undefined;
      return {
        ok: true,
        message: typeof slug === "string" && slug !== "" ? slug : typeof id === "string" ? id : "",
      };
    };
    const api = Browser.of({
      api: (method, path, csrf, body) =>
        detailed((signal) => send(method, path, csrf, body, undefined, signal)),
      uploadFile: (file, csrf) =>
        attempt(() => upload(file, csrf), { ok: false, message: "Upload failed. Try again." }),
      getJson: (path) => json((signal) => request(path, signal)),
      post: (path, csrf, body) =>
        attempt(async (signal) => (await request(path, signal, csrf, body)).ok, false),
      postJson: (path, csrf, body) => json((signal) => request(path, signal, csrf, body)),
      getJsonDetailed: (path) =>
        detailed((signal) => request(path, signal, undefined, undefined, "no-store")),
      postJsonDetailed: (path, csrf, body) =>
        detailed((signal) => request(path, signal, csrf, body)),
      setBeforeUnload: (active) =>
        Effect.sync(() => {
          window.removeEventListener("beforeunload", warnUnload);
          if (active) window.addEventListener("beforeunload", warnUnload);
        }),
      selectText: (selector) =>
        Effect.sync(() => {
          const selection = window.getSelection();
          if (selection === null) return;
          onElement(selector, (element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            selection.removeAllRanges();
            selection.addRange(range);
            element.focus();
          });
        }),
      navigate: (href) =>
        Effect.sync(() => {
          window.location.assign(at(href));
        }),
      probe: (url) =>
        attempt(async () => {
          // A site on its own origin sends no CORS headers, so its answer cannot be read: ask with
          // `no-cors`, where an opaque answer means something answered and a network error means not.
          // On this origin the answer is readable, so a success status is needed.
          const crossOrigin = new URL(url, window.location.href).origin !== window.location.origin;
          const response = await fetch(url, {
            mode: crossOrigin ? "no-cors" : "cors",
            cache: "no-store",
            credentials: "omit",
            referrerPolicy: "no-referrer",
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          });
          void response.body?.cancel();
          return response.type === "opaque" ? crossOrigin : response.ok;
        }, false),
      replaceUrl: (path) =>
        Effect.sync(() => {
          window.history.replaceState(window.history.state, "", at(path));
        }),
      pushUrl: (path) =>
        Effect.sync(() => {
          window.history.pushState(window.history.state, "", at(path));
        }),
      popped: Stream.callback<string>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const onPop = (): void => {
              Queue.offerUnsafe(queue, `${window.location.pathname}${window.location.search}`);
            };
            window.addEventListener("popstate", onPop);
            return onPop;
          }),
          (onPop) => Effect.sync(() => window.removeEventListener("popstate", onPop)),
        ),
      ),
      rememberLayout,
      focus: (selector) =>
        Effect.sync(() =>
          onElement(selector, (element) => {
            element.focus();
            if (element instanceof HTMLInputElement) element.select();
          }),
        ),
      reveal: (selector) =>
        // One frame later, so an element the same update adds is on the page.
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => {
                onElement(selector, (element) => element.scrollIntoView({ block: "nearest" }));
                resolve();
              });
            }),
        ),
      submit: (selector) =>
        Effect.sync(() => {
          const form = document.querySelector(selector);
          if (form instanceof HTMLFormElement) form.requestSubmit();
        }),
      blur: (selector) => Effect.sync(() => onElement(selector, (element) => element.blur())),
      applyTheme: (theme) => Effect.sync(() => syncThemeChrome(theme, scheduleMeta)),
      shownTheme: Effect.sync(() => {
        const theme = document.documentElement.dataset["theme"];
        if (theme === "light" || theme === "dark") return theme;
        return systemDark()?.matches === true ? "dark" : "light";
      }),
      focusHandlesEnter: Effect.sync(() => {
        const active = document.activeElement;
        return active !== null && active !== document.body && active.closest(INTERACTIVE) !== null;
      }),
      copy: (text) => attempt(() => navigator.clipboard.writeText(text).then(() => true), false),
      canShare: Effect.sync(nativeShare),
      share: ({ title, url }) =>
        attempt(
          async (): Promise<ShareOutcome> =>
            nativeShare()
              ? navigator.share({ title, url }).then(
                  () => "ok",
                  (error: unknown) =>
                    Predicate.isObject(error) && error["name"] === "AbortError"
                      ? "cancelled"
                      : "failed",
                )
              : "failed",
          "failed",
        ),
    });
    return Layer.effect(
      Browser,
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const query = systemDark();
            const onChange = (): void => {
              if (document.documentElement.dataset["theme"] === undefined)
                syncThemeChrome("system", scheduleMeta);
            };
            query?.addEventListener("change", onChange);
            return { query, onChange };
          }),
          ({ query, onChange }) =>
            Effect.sync(() => {
              cancelTimer();
              query?.removeEventListener("change", onChange);
            }),
        );
        return api;
      }),
    );
  };
}
