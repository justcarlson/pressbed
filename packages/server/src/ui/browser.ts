/**
 * `Browser`: everything the management app does to the page outside its own view: fetch, navigate,
 * focus, theme and clipboard. Commands call it, so a test swaps in a fake and the server renders
 * with a no-op copy. Nothing here fails: a failed request is `undefined` or `false`.
 */
import { Context, Effect, Layer, Predicate } from "effect";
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

const FAILED: DetailedJson = { ok: false, status: 0, data: undefined };

/** The JSON body of an answer, or `undefined` when it has none. */
const bodyOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a body that is not JSON reads as none
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
};

/** Warns before the page unloads while an unsaved one-time link is on screen. */
const warnUnload = (event: BeforeUnloadEvent): void => {
  event.preventDefault();
  // Older browsers need a return value to show the prompt.
  event.returnValue = "";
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
  /** Turn the browser's "leave page?" prompt on or off. */
  readonly setBeforeUnload: (active: boolean) => Effect.Effect<void>;
  /** Select the text of the element that `selector` names, so a person can copy it by hand. */
  readonly selectText: (selector: string) => Effect.Effect<void>;
  readonly navigate: (href: string) => Effect.Effect<void>;
  /** Replace the address bar with `path`, without a reload. */
  readonly replaceUrl: (path: string) => Effect.Effect<void>;
  readonly focus: (selector: string) => Effect.Effect<void>;
  /** Scroll the element that `selector` names into view, if it is not. */
  readonly reveal: (selector: string) => Effect.Effect<void>;
  /** Submit the form that `selector` names, so a real POST leaves the page. */
  readonly submit: (selector: string) => Effect.Effect<void>;
  /** Set `<html data-theme>` and the `theme-color` meta. */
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
      setBeforeUnload: () => Effect.void,
      selectText: () => Effect.void,
      navigate: () => Effect.void,
      replaceUrl: () => Effect.void,
      focus: () => Effect.void,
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
    const at = (path: string): string => (path.startsWith("/") ? `${prefix}${path}` : path);
    return Layer.succeed(
      Browser,
      Browser.of({
        getJson: (path) =>
          Effect.promise(async () => {
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a failed fetch or clipboard call becomes a plain result
            try {
              const response = await fetch(at(path), {
                headers: { Accept: "application/json" },
                credentials: "same-origin",
              });
              return response.ok ? ((await response.json()) as unknown) : undefined;
            } catch {
              return undefined;
            }
          }),
        post: (path, csrf, body) =>
          Effect.promise(async () => {
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a failed fetch or clipboard call becomes a plain result
            try {
              const response = await fetch(at(path), {
                method: "POST",
                headers: {
                  Accept: "application/json",
                  "X-CSRF-Token": csrf,
                  ...(body === undefined ? {} : { "Content-Type": "application/json" }),
                },
                credentials: "same-origin",
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              });
              return response.ok;
            } catch {
              return false;
            }
          }),
        postJson: (path, csrf, body) =>
          Effect.promise(async () => {
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a failed fetch or clipboard call becomes a plain result
            try {
              const response = await fetch(at(path), {
                method: "POST",
                headers: {
                  Accept: "application/json",
                  "X-CSRF-Token": csrf,
                  "Content-Type": "application/json",
                },
                credentials: "same-origin",
                body: JSON.stringify(body),
              });
              return response.ok ? ((await response.json()) as unknown) : undefined;
            } catch {
              return undefined;
            }
          }),
        getJsonDetailed: (path) =>
          Effect.promise(async (): Promise<DetailedJson> => {
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a failed fetch becomes a plain result
            try {
              const response = await fetch(at(path), {
                headers: { Accept: "application/json" },
                credentials: "same-origin",
                cache: "no-store",
              });
              const data = await bodyOf(response);
              return { ok: response.ok, status: response.status, data };
            } catch {
              return FAILED;
            }
          }),
        postJsonDetailed: (path, csrf, body) =>
          Effect.promise(async (): Promise<DetailedJson> => {
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a failed fetch becomes a plain result
            try {
              const response = await fetch(at(path), {
                method: "POST",
                headers: {
                  Accept: "application/json",
                  "X-CSRF-Token": csrf,
                  "Content-Type": "application/json",
                },
                credentials: "same-origin",
                body: JSON.stringify(body),
              });
              const data = await bodyOf(response);
              return { ok: response.ok, status: response.status, data };
            } catch {
              return FAILED;
            }
          }),
        setBeforeUnload: (active) =>
          Effect.sync(() => {
            window.removeEventListener("beforeunload", warnUnload);
            if (active) window.addEventListener("beforeunload", warnUnload);
          }),
        selectText: (selector) =>
          Effect.sync(() => {
            const element = document.querySelector(selector);
            const selection = window.getSelection();
            if (!(element instanceof HTMLElement) || selection === null) return;
            const range = document.createRange();
            range.selectNodeContents(element);
            selection.removeAllRanges();
            selection.addRange(range);
            element.focus();
          }),
        navigate: (href) =>
          Effect.sync(() => {
            window.location.assign(at(href));
          }),
        replaceUrl: (path) =>
          Effect.sync(() => {
            window.history.replaceState(window.history.state, "", at(path));
          }),
        focus: (selector) =>
          Effect.sync(() => {
            const element = document.querySelector(selector);
            if (element instanceof HTMLElement) {
              element.focus();
              if (element instanceof HTMLInputElement) element.select();
            }
          }),
        reveal: (selector) =>
          // One frame later, so an element the same update adds is on the page.
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => {
                  const element = document.querySelector(selector);
                  if (element instanceof HTMLElement) element.scrollIntoView({ block: "nearest" });
                  resolve();
                });
              }),
          ),
        submit: (selector) =>
          Effect.sync(() => {
            const form = document.querySelector(selector);
            if (form instanceof HTMLFormElement) form.requestSubmit();
          }),
        applyTheme: (theme) =>
          Effect.sync(() => {
            const root = document.documentElement;
            if (theme === "system") delete root.dataset["theme"];
            else root.dataset["theme"] = theme;
            for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.remove();
            const add = (content: string, media?: string): void => {
              const meta = document.createElement("meta");
              meta.name = "theme-color";
              meta.content = content;
              if (media !== undefined) meta.media = media;
              document.head.append(meta);
            };
            if (theme === "system") {
              add(THEME_COLORS.light, "(prefers-color-scheme: light)");
              add(THEME_COLORS.dark, "(prefers-color-scheme: dark)");
            } else add(THEME_COLORS[theme]);
          }),
        shownTheme: Effect.sync(() => {
          const theme = document.documentElement.dataset["theme"];
          if (theme === "light" || theme === "dark") return theme;
          return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
        }),
        focusHandlesEnter: Effect.sync(() => {
          const active = document.activeElement;
          return (
            active !== null && active !== document.body && active.closest(INTERACTIVE) !== null
          );
        }),
        copy: (text) =>
          Effect.promise(async () => {
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: a failed fetch or clipboard call becomes a plain result
            try {
              await navigator.clipboard.writeText(text);
              return true;
            } catch {
              return false;
            }
          }),
        canShare: Effect.sync(
          () => typeof navigator !== "undefined" && typeof navigator.share === "function",
        ),
        share: ({ title, url }) =>
          Effect.promise(async (): Promise<ShareOutcome> => {
            if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
              return "failed";
            }
            // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser adapter: native share rejection becomes a plain result
            try {
              await navigator.share({ title, url });
              return "ok";
            } catch (error) {
              return Predicate.isObject(error) && error["name"] === "AbortError"
                ? "cancelled"
                : "failed";
            }
          }),
      }),
    );
  };
}
