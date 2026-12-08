/** `PbPopover` and `PbTooltip`: anchored overlays. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Popover, Tooltip } from "effect/ui/kit";
import type { IconName } from "../icons.ts";
import { Button, IconButton } from "./button.ts";

export interface PbPopoverOptions<M, C extends View.Children<M>, T extends View.Children<M> = []> {
  readonly key?: string | undefined;
  readonly open: boolean;
  /** The trigger's text. `triggerContent` replaces it. */
  readonly trigger: string;
  /** Children drawn inside the trigger button in place of `trigger`, such as an avatar. */
  readonly triggerContent?: T | undefined;
  /** Classes added to the trigger button. */
  readonly triggerClass?: string | undefined;
  /** The trigger's accessible name, when its content is not text. */
  readonly triggerLabel?: string | undefined;
  readonly title?: string | undefined;
  /** A class for the popup, such as a width. */
  readonly popupClass?: string | undefined;
  /** Where the popup sits against the trigger. The default is `"center"`. */
  readonly align?: "start" | "center" | "end" | undefined;
  /**
   * Keep the popup above or below its trigger. Without it a popup that fits neither side moves
   * beside the trigger, where it can slide over the page header on a short screen.
   */
  readonly stayOnAxis?: boolean | undefined;
  /** Keep the popup clear of the sticky page header. For a trigger below the header. */
  readonly belowHeader?: boolean | undefined;
  readonly onOpenChange: (open: boolean, reason: string) => M | undefined;
  readonly children?: C | undefined;
}

export const PbPopover = <M, C extends View.Children<M> = [], T extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbPopoverOptions<M, C, T>,
) =>
  Popover(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: {
      open: options.open,
      sideOffset: 6,
      collisionPadding:
        options.belowHeader === true ? { top: 96, right: 12, bottom: 12, left: 12 } : 12,
      ...(options.align === undefined ? {} : { align: options.align }),
      ...(options.stayOnAxis === true
        ? { collisionAvoidance: { side: "flip", fallbackAxisSide: "none" } as const }
        : {}),
    },
    onEmit: {
      RequestedOpen: ({ reason }) => options.onOpenChange(true, reason),
      RequestedClose: ({ reason }) => options.onOpenChange(false, reason),
      Settled: () => undefined,
    },
    view: (popover) =>
      h.div.class("pb-popover-root").children(
        popover
          .trigger({
            element: Button(h)
              .class(options.triggerClass ?? "")
              .attr("aria-label", options.triggerLabel),
          })
          .children(options.triggerContent ?? options.trigger),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class("pb-positioner"))
              .children(
                popover
                  .popup(h.div.class(`pb-overlay pb-popover pb-popup ${options.popupClass ?? ""}`))
                  .children(
                    options.title !== undefined &&
                      popover.title(h.h2.class("pb-dialog-title")).children(options.title),
                    options.children,
                  ),
              ),
          ),
      ),
  });

export interface PbTooltipOptions<M> {
  readonly key?: string | undefined;
  readonly open: boolean;
  /** The tooltip text. It also names the icon button. */
  readonly text: string;
  readonly icon: IconName;
  readonly onOpenChange: (open: boolean) => M | undefined;
  readonly onPress?: M | undefined;
}

/** An icon button with a tooltip that repeats its name for pointer users. */
export const PbTooltip = <M>(h: Html.H<M>, options: PbTooltipOptions<M>) =>
  Tooltip(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: { open: options.open, sideOffset: 6 },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
    },
    view: (tooltip) =>
      h.span
        .class("pb-tooltip-root")
        .children(
          tooltip.trigger(
            IconButton(h, { icon: options.icon, label: options.text, onPress: options.onPress }),
          ),
          tooltip
            .positioner(h.div.class("pb-positioner"))
            .children(tooltip.popup(h.div.class("pb-tooltip pb-popup")).children(options.text)),
        ),
  });
