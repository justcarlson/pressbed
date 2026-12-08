/** `PbSelect`: pick one value from a short list. */
import type { Html } from "effect/ui/html";
import { Select } from "effect/ui/kit";
import { Icon } from "../icons.ts";

export interface PbOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

const kitItems = (items: ReadonlyArray<PbOption>) =>
  items.map((item) =>
    item.disabled === true
      ? { value: item.value, label: item.label, disabled: true }
      : { value: item.value, label: item.label },
  );

export interface PbSelectOptions<M> {
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly value: string | null;
  readonly items: ReadonlyArray<PbOption>;
  readonly label: string;
  readonly placeholder?: string | undefined;
  readonly name?: string | undefined;
  readonly onOpenChange: (open: boolean) => M | undefined;
  readonly onPick: (value: string) => M | undefined;
}

export const PbSelect = <M>(h: Html.H<M>, options: PbSelectOptions<M>) => {
  const selected = options.items.find((item) => item.value === options.value);
  return Select(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: {
      open: options.open,
      value: options.value,
      // Open below the trigger. The kit default covers the trigger with the selected item.
      alignItemWithTrigger: false,
      // Flip above the trigger when there is no room below, and keep 12px from every edge.
      collisionPadding: 12,
      align: "start",
      sideOffset: 4,
      items: kitItems(options.items),
      ...(options.name === undefined ? {} : { name: options.name }),
    },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Picked: ({ value }) => (typeof value === "string" ? options.onPick(value) : undefined),
      Settled: () => undefined,
    },
    view: (select) =>
      h.div.class("pb-select").children(
        select.label(h.div.class("pb-sr-only")).children(options.label),
        select
          .trigger(h.button.class("pb-button pb-select-trigger").attr("data-size", "md"))
          .children(
            select.value(h.span).children(selected?.label ?? options.placeholder ?? "Select…"),
            select.icon(h.span).children(Icon(h, "chevronDown")),
          ),
        select.positioner(h.div.class("pb-positioner")).children(
          select.popup(h.div.class("pb-overlay pb-select-popup pb-popup")).children(
            options.items.map((item) =>
              select.item({ element: h.div.class("pb-option"), value: item.value }).children(
                select.itemText(h.div).children(item.label),
                select
                  .itemIndicator({
                    element: h.span.class("pb-option-indicator"),
                    value: item.value,
                  })
                  ?.children(Icon(h, "check")),
              ),
            ),
          ),
        ),
      ),
  });
};
