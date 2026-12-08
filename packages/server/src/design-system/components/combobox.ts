/** `PbCombobox`: type to filter a list, then pick one value. */
import type { Html } from "effect/ui/html";
import { Mount } from "effect/ui";
import { Combobox, Dismissal } from "effect/ui/kit";
import { Icon } from "../icons.ts";
import type { PbOption } from "./select.ts";

/** A combobox option. `detail` is a muted second line, such as an email or a member count. */
export interface PbComboOption extends PbOption {
  readonly detail?: string | undefined;
}

export interface PbComboboxOptions<M> {
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly value: string | null;
  readonly inputValue: string;
  readonly items: ReadonlyArray<PbComboOption>;
  readonly label: string;
  readonly placeholder?: string | undefined;
  readonly emptyText?: string | undefined;
  readonly name?: string | undefined;
  readonly onOpenChange: (open: boolean) => M | undefined;
  readonly onPick: (value: string | null) => M | undefined;
  readonly onInput: (inputValue: string, reason: string) => M | undefined;
}

/** While open, claim Escape and outside presses so a parent dialog stays open. */
const dismissing = <M, E extends { onMount: (...args: never[]) => E }>(
  popup: E,
  options: PbComboboxOptions<M>,
): E => {
  if (!options.open) return popup;
  const close = options.onOpenChange(false);
  const mount = Dismissal.TrackDismissal({
    insideSelector: "[data-combobox-inside]",
    reasons: ["escape-key", "outside-press"],
  });
  return (popup.onMount as (mount: unknown) => E)(
    close === undefined ? mount : Mount.map(mount, () => close),
  );
};

export const PbCombobox = <M>(h: Html.H<M>, options: PbComboboxOptions<M>) => {
  const details = new Map(options.items.map((item) => [item.value, item.detail]));
  return Combobox(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: {
      open: options.open,
      // Not modal: a modal combobox blocks its sibling controls (such as the Invite button next
      // to it) and hides them from assistive tech. The popup joins the dialog dismissal stack
      // instead, so a press outside or Escape closes only this popup, not a parent dialog.
      value: options.value,
      inputValue: options.inputValue,
      // A short landscape screen: the popup keeps below the sticky header and never flips over it.
      side: "bottom",
      collisionPadding: { top: 96, right: 12, bottom: 12, left: 12 },
      align: "start",
      sideOffset: 4,
      items: options.items.map((item) =>
        item.disabled === true
          ? { value: item.value, label: item.label, disabled: true }
          : { value: item.value, label: item.label },
      ),
      ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
      ...(options.name === undefined ? {} : { name: options.name }),
    },
    onEmit: {
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Picked: ({ value }) =>
        typeof value === "string" || value === null ? options.onPick(value) : undefined,
      RequestedInputValue: ({ inputValue, reason }) => options.onInput(inputValue, reason),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: (combobox) =>
      h.div.class("pb-combobox-root").children(
        combobox.label(h.div.class("pb-sr-only")).children(options.label),
        combobox
          .inputGroup(h.div.class("pb-combobox").attr("data-combobox-inside", ""))
          .children(
            combobox.input(
              h.input.class("pb-input pb-combobox-input").attr("placeholder", options.placeholder),
            ),
            combobox
              .trigger(
                h.button
                  .class("pb-button pb-icon-button")
                  .attrs({ "data-variant": "ghost", "data-size": "sm" }),
              )
              .children(combobox.icon(h.span).children(Icon(h, "chevronDown"))),
          ),
        combobox.positioner(h.div.class("pb-positioner")).children(
          dismissing(
            combobox.popup(h.div.class("pb-overlay pb-combobox-popup pb-popup")),
            options,
          ).children(
            combobox
              .empty(h.div.class("pb-combobox-empty"))
              .children(options.emptyText ?? "No matches"),
            combobox.list(h.div).children(
              combobox.items.map((item) =>
                combobox.item({ element: h.div.class("pb-option"), value: item.value }).children(
                  details.get(item.value) === undefined
                    ? item.label
                    : h.span
                        .class("pb-option-text")
                        .children(
                          h.span.class("pb-option-label").children(item.label),
                          h.span.class("pb-option-detail").children(details.get(item.value) ?? ""),
                        ),
                  combobox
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
      ),
  });
};
