/**
 * `PbDialog` and `PbAlertDialog`: the kit's controlled dialogs with the Pressbed look. The caller
 * owns `open` and answers each open or close request through `onOpenChange`.
 */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { AlertDialog, Dialog } from "effect/ui/kit";
import { Button, IconButton } from "./button.ts";

export interface PbDialogOptions<M, C extends View.Children<M>, F extends View.Children<M>> {
  /** Needed when one view draws two dialogs. */
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly title: string;
  readonly description?: string | undefined;
  /** The trigger button's text. Without it the dialog has no trigger. */
  readonly trigger?: string | undefined;
  /** `false` draws the dialog in place: never modal, and `hidden` while closed. */
  readonly topLayer?: boolean | undefined;
  readonly size?: "md" | "lg" | undefined;
  /** Draws a top-right × button that closes the dialog. */
  readonly closeButton?: boolean | undefined;
  /** Extra classes for the popup, the viewport and the title, such as a command palette's. */
  readonly popupClass?: string | undefined;
  readonly viewportClass?: string | undefined;
  readonly titleClass?: string | undefined;
  /** Asked with `true` to open and `false` to close. Return `undefined` to refuse. */
  readonly onOpenChange: (open: boolean, reason: string) => M | undefined;
  readonly children?: C | undefined;
  /** The actions row, such as Cancel and Save. */
  readonly footer?: F | undefined;
}

const joinClass = (base: string, extra: string | undefined): string =>
  extra === undefined || extra === "" ? base : `${base} ${extra}`;

export const PbDialog = <M, C extends View.Children<M> = [], F extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbDialogOptions<M, C, F>,
) =>
  Dialog(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props:
      options.topLayer === undefined
        ? { open: options.open }
        : { open: options.open, topLayer: options.topLayer },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true, "trigger-press"),
      RequestedClose: ({ reason }) => options.onOpenChange(false, reason),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class("pb-dialog-root").children(
        options.trigger !== undefined && dialog.trigger(Button(h)).children(options.trigger),
        dialog.portal(h.div)?.children(
          options.topLayer !== false && dialog.backdrop(h.div.class("pb-backdrop")),
          dialog
            .viewport(h.div.class(joinClass("pb-dialog-viewport", options.viewportClass)))
            .attr("data-inline", options.topLayer === false ? "" : undefined)
            .children(
              dialog
                .popup(h.div.class(joinClass("pb-dialog pb-popup", options.popupClass)))
                .attrs({
                  "data-size": options.size ?? "md",
                  "data-inline": options.topLayer === false ? "" : undefined,
                })
                .children(
                  options.closeButton === true &&
                    dialog
                      .close(IconButton(h, { icon: "x", label: "Close", size: "sm" }))
                      .class("pb-dialog-close"),
                  dialog
                    .title(h.h2.class(joinClass("pb-dialog-title", options.titleClass)))
                    .children(options.title),
                  options.description !== undefined &&
                    dialog
                      .description(h.p.class("pb-dialog-description"))
                      .children(options.description),
                  options.children !== undefined &&
                    h.div.class("pb-dialog-body").children(options.children),
                  options.footer !== undefined &&
                    h.div.class("pb-dialog-actions").children(options.footer),
                ),
            ),
        ),
      ),
  });

export interface PbAlertDialogOptions<M, C extends View.Children<M> = []> {
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  /** The trigger button's text. Without it the dialog has no trigger. */
  readonly trigger?: string | undefined;
  readonly confirmLabel: string;
  readonly cancelLabel?: string | undefined;
  /** Draws the confirm button in the destructive color. */
  readonly destructive?: boolean | undefined;
  readonly onOpenChange: (open: boolean, reason: string) => M | undefined;
  /** Sent by the confirm button. The caller closes the dialog when it is done. */
  readonly onConfirm: M;
  /** Drawn between the description and the actions, such as a type-to-confirm field. */
  readonly children?: C | undefined;
  /** Holds the confirm button until the caller's check passes. */
  readonly confirmDisabled?: boolean | undefined;
}

/**
 * A confirmation that interrupts. Cancel takes the first focus, so Enter never confirms by
 * accident, and a press outside does not dismiss it.
 */
export const PbAlertDialog = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbAlertDialogOptions<M, C>,
) =>
  AlertDialog(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true, "trigger-press"),
      RequestedClose: ({ reason }) => options.onOpenChange(false, reason),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class("pb-dialog-root").children(
        options.trigger !== undefined &&
          dialog
            .trigger(
              Button(h, { variant: options.destructive === true ? "destructive" : "secondary" }),
            )
            .children(options.trigger),
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class("pb-backdrop")),
          dialog.viewport(h.div.class("pb-dialog-viewport")).children(
            dialog.popup(h.div.class("pb-dialog pb-popup")).children(
              dialog.title(h.h2.class("pb-dialog-title")).children(options.title),
              dialog.description(h.p.class("pb-dialog-description")).children(options.description),
              options.children !== undefined &&
                h.div.class("pb-dialog-body").children(options.children),
              h.div.class("pb-dialog-actions").children(
                dialog
                  .close(dialog.initialFocus(Button(h)))
                  .children(options.cancelLabel ?? "Cancel"),
                Button(h, {
                  variant: options.destructive === true ? "destructive" : "primary",
                  disabled: options.confirmDisabled === true,
                  onPress: options.onConfirm,
                })
                  .attr("data-confirm", "")
                  .children(options.confirmLabel),
              ),
            ),
          ),
        ),
      ),
  });
