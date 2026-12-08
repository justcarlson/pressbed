/** `PbMenu`: an actions menu behind a button, such as a row's "more" menu. */
import type { Html } from "effect/ui/html";
import { Menu } from "effect/ui/kit";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";
import { Button } from "./button.ts";

export interface PbMenuItem {
  readonly value: string;
  readonly label: string;
  readonly icon?: IconName | undefined;
  readonly disabled?: boolean | undefined;
  readonly destructive?: boolean | undefined;
}

export interface PbMenuOptions<M> {
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly items: ReadonlyArray<PbMenuItem>;
  /** The trigger's accessible name. */
  readonly label: string;
  /** The trigger's icon. Without it the trigger shows the label as text. */
  readonly icon?: IconName | undefined;
  /** Extra attributes on the trigger, such as `data-*` hooks. */
  readonly triggerAttrs?: Readonly<Record<string, string>> | undefined;
  readonly onOpenChange: (open: boolean) => M | undefined;
  readonly onPick: (value: string) => M | undefined;
}

const isDestructive = (item: PbMenuItem): boolean => item.destructive === true;

export const PbMenu = <M>(h: Html.H<M>, options: PbMenuOptions<M>) =>
  Menu(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: {
      open: options.open,
      sideOffset: 4,
      align: "end",
      // The top edge clears the sticky header, so a menu shrinks and scrolls instead of covering it.
      collisionPadding: { top: 96, right: 12, bottom: 12, left: 12 },
      items: options.items.map((item) =>
        item.disabled === true
          ? { value: item.value, label: item.label, disabled: true }
          : { value: item.value, label: item.label },
      ),
    },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Picked: ({ value }) => options.onPick(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class("pb-menu-root").children(
        menu.trigger({
          element:
            options.icon === undefined
              ? Button(h)
                  .attrs(options.triggerAttrs ?? {})
                  .children(options.label, Icon(h, "chevronDown"))
              : Button(h, { variant: "ghost" })
                  .class("pb-icon-button")
                  .attrs({
                    ...options.triggerAttrs,
                    "aria-label": options.label,
                    title: options.label,
                  })
                  .children(Icon(h, options.icon)),
        }),
        menu.positioner(h.div.class("pb-positioner")).children(
          menu.popup(h.div.class("pb-overlay pb-menu pb-popup")).children(
            options.items.flatMap((item, index) => {
              const destructive = item.destructive === true;
              // A hairline before the first destructive item, unless nothing safe comes before it.
              const firstDestructive =
                destructive && index > 0 && !options.items.slice(0, index).some(isDestructive);
              return [
                firstDestructive
                  ? h.div.key(`sep:${item.value}`).class("pb-menu-sep").attr("role", "separator")
                  : undefined,
                menu
                  .item({
                    element: h.div
                      .class("pb-menu-item")
                      .attr("data-tone", destructive ? "destructive" : undefined),
                    value: item.value,
                  })
                  .children(item.icon !== undefined && Icon(h, item.icon), item.label),
              ];
            }),
          ),
        ),
      ),
  });
