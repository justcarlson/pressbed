/** `PbMenu`: an actions menu behind a button, such as a row's "more" menu. */
import type { Html } from "effect/ui/html";
import { Menu } from "effect/ui/kit";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";
import { Button, IconButton, defined, kitItems, openChangeEmits } from "./button.ts";
import type { Controlled } from "./button.ts";

export interface PbMenuItem {
  readonly value: string;
  readonly label: string;
  readonly icon?: IconName | undefined;
  readonly disabled?: boolean | undefined;
  readonly destructive?: boolean | undefined;
}

export interface PbMenuOptions<M> extends Controlled<M> {
  readonly items: ReadonlyArray<PbMenuItem>;
  /** The trigger's accessible name. */
  readonly label: string;
  /** The trigger's icon. Without it the trigger shows the label as text. */
  readonly icon?: IconName | undefined;
  /** Extra attributes on the trigger, such as `data-*` hooks. */
  readonly triggerAttrs?: Readonly<Record<string, string>> | undefined;
  readonly onPick: (value: string) => M | undefined;
}

export const PbMenu = <M>(h: Html.H<M>, options: PbMenuOptions<M>) => {
  // A hairline goes before the first destructive item, unless nothing safe comes before it.
  const firstDestructive = options.items.findIndex((item) => item.destructive === true);
  return Menu(h, {
    ...defined({ key: options.key }),
    props: {
      open: options.open,
      sideOffset: 4,
      align: "end",
      // The top edge clears the sticky header, so a menu shrinks and scrolls instead of covering it.
      collisionPadding: { top: 96, right: 12, bottom: 12, left: 12 },
      items: kitItems(options.items),
    },
    onEmit: {
      ...openChangeEmits(options.onOpenChange),
      Picked: ({ value }) => options.onPick(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
    },
    view: (menu) =>
      h.div.class("pb-menu-root").children(
        menu.trigger({
          element: (options.icon === undefined
            ? Button(h).children(options.label, Icon(h, "chevronDown"))
            : IconButton(h, { icon: options.icon, label: options.label })
          ).attrs(options.triggerAttrs ?? {}),
        }),
        menu.positioner(h.div.class("pb-positioner")).children(
          menu.popup(h.div.class("pb-overlay pb-menu pb-popup")).children(
            options.items.flatMap((item, index) => [
              index > 0 &&
                index === firstDestructive &&
                h.div.key(`sep:${item.value}`).class("pb-menu-sep").attr("role", "separator"),
              menu
                .item({
                  element: h.div
                    .class("pb-menu-item")
                    .attr("data-tone", item.destructive === true ? "destructive" : undefined),
                  value: item.value,
                })
                .children(item.icon !== undefined && Icon(h, item.icon), item.label),
            ]),
          ),
        ),
      ),
  });
};
