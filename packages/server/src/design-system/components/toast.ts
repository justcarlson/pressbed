/**
 * `PbToastHost`: draws the app body and the toast stack. Render it once near the root. Any
 * component in `children` can `$.send(ToastProvider, { _tag: "RequestedAdd", toast })`.
 *
 * Services post through `Toaster`: the root must `Component.provide(Toaster.layer)`, because the
 * host always renders a `ToasterRelay`.
 */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { ToasterRelay, ToastProvider } from "effect/ui/kit";
import { Icon } from "../icons.ts";

export interface PbToastHostOptions<M, C extends View.Children<M>> {
  readonly key?: string | undefined;
  /** Milliseconds before a toast closes. The default is 5000; `0` keeps toasts open. */
  readonly timeout?: number | undefined;
  /** Toasts shown at once. The default is 3. */
  readonly limit?: number | undefined;
  /** `false` draws the stack in place instead of in the top layer. */
  readonly topLayer?: boolean | undefined;
  /**
   * A button drawn on every toast of `type`, such as "Undo". Its press sends `onPress(toast)`, so
   * each toast's button acts on that toast's own change.
   */
  readonly action?:
    | {
        readonly type: string;
        readonly label: string;
        readonly onPress: (toast: { readonly id: string }) => M;
      }
    | undefined;
  readonly children?: C | undefined;
}

export const PbToastHost = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbToastHostOptions<M, C> = {},
) =>
  ToastProvider(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.topLayer === undefined ? {} : { topLayer: options.topLayer }),
      swipeDirections: ["right", "down"],
    },
    view: (toasts) =>
      h.div.class("pb-toast-host").children(
        options.children,
        ToasterRelay(h, {}),
        toasts.viewport(h.div.class("pb-toasts").attr("aria-label", "Notifications")).children(
          toasts.toasts.map((toast) =>
            toasts.root({ element: h.div.class("pb-toast"), toast }).children(
              h.div
                .class("pb-toast-body")
                .children(
                  toasts
                    .title({ element: h.strong.class("pb-toast-title"), toast })
                    .children(toast.title ?? ""),
                  toast.description === undefined
                    ? undefined
                    : toasts
                        .description({ element: h.p.class("pb-toast-description"), toast })
                        .children(toast.description),
                ),
              options.action !== undefined && toast.type === options.action.type
                ? toasts
                    .action({
                      element: h.button
                        .class("pb-button pb-toast-action")
                        .attrs({ "data-variant": "secondary", "data-size": "sm" })
                        .on("click", options.action.onPress(toast)),
                      toast,
                    })
                    .children(options.action.label)
                : undefined,
              toasts
                .close({
                  element: h.button.class("pb-button pb-icon-button pb-toast-close").attrs({
                    "data-variant": "ghost",
                    "data-size": "sm",
                    "aria-label": "Dismiss",
                    title: "Dismiss",
                  }),
                  toast,
                })
                .children(Icon(h, "x")),
            ),
          ),
        ),
      ),
  });
