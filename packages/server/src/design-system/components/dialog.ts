/**
 * `PbDialog` and `PbAlertDialog`: the kit's controlled dialogs with the Pressbed look. The caller
 * owns `open` and answers each open or close request through `onOpenChange`.
 */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { AlertDialog, Dialog, type AlertDialogParts } from "effect/ui/kit";
import { Button, type ButtonVariant, IconButton, defined, openChangeEmits } from "./button.ts";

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

/** What both dialogs draw: an optional trigger, then the backdrop, viewport and popup. */
interface Frame<M, C extends View.Children<M>, F extends View.Children<M>> extends Omit<
  PbDialogOptions<M, C, F>,
  "key" | "open" | "topLayer" | "onOpenChange" | "size"
> {
  readonly triggerVariant?: ButtonVariant | undefined;
  readonly inline?: boolean | undefined;
  readonly size?: string | undefined;
}

const frame = <M, C extends View.Children<M>, F extends View.Children<M>>(
  h: Html.H<M>,
  dialog: AlertDialogParts,
  options: Frame<M, C, F>,
) => {
  const inline = options.inline === true ? "" : undefined;
  return h.div.class("pb-dialog-root").children(
    options.trigger !== undefined &&
      dialog.trigger(Button(h, { variant: options.triggerVariant })).children(options.trigger),
    dialog.portal(h.div)?.children(
      inline === undefined && dialog.backdrop(h.div.class("pb-backdrop")),
      dialog
        .viewport(h.div.class("pb-dialog-viewport", options.viewportClass))
        .attr("data-inline", inline)
        .children(
          dialog
            .popup(h.div.class("pb-dialog pb-popup", options.popupClass))
            .attrs({ "data-size": options.size, "data-inline": inline })
            .children(
              options.closeButton === true &&
                dialog
                  .close(IconButton(h, { icon: "x", label: "Close", size: "sm" }))
                  .class("pb-dialog-close"),
              dialog
                .title(h.h2.class("pb-dialog-title", options.titleClass))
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
  );
};

export const PbDialog = <M, C extends View.Children<M> = [], F extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbDialogOptions<M, C, F>,
) =>
  Dialog(h, {
    ...defined({ key: options.key }),
    props: { open: options.open, ...defined({ topLayer: options.topLayer }) },
    onEmit: openChangeEmits(options.onOpenChange),
    view: (dialog) =>
      frame(h, dialog, {
        ...options,
        inline: options.topLayer === false,
        size: options.size ?? "md",
      }),
  });

/** `children` are drawn between the description and the actions, such as a type-to-confirm field. */
export interface PbAlertDialogOptions<M, C extends View.Children<M> = []> extends Pick<
  PbDialogOptions<M, C, []>,
  "key" | "open" | "title" | "trigger" | "onOpenChange" | "children"
> {
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string | undefined;
  /** Draws the confirm button in the destructive color. */
  readonly destructive?: boolean | undefined;
  /** Sent by the confirm button. The caller closes the dialog when it is done. */
  readonly onConfirm: M;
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
) => {
  const destructive = options.destructive === true;
  return AlertDialog(h, {
    ...defined({ key: options.key }),
    props: { open: options.open },
    onEmit: openChangeEmits(options.onOpenChange),
    view: (dialog) =>
      frame(h, dialog, {
        title: options.title,
        description: options.description,
        trigger: options.trigger,
        triggerVariant: destructive ? "destructive" : "secondary",
        children: options.children,
        footer: [
          dialog.close(dialog.initialFocus(Button(h))).children(options.cancelLabel ?? "Cancel"),
          Button(h, {
            variant: destructive ? "destructive" : "primary",
            disabled: options.confirmDisabled === true,
            onPress: options.onConfirm,
          })
            .attr("data-confirm", "")
            .children(options.confirmLabel),
        ],
      }),
  });
};
