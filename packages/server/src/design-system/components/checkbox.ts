/** `PbCheckbox`: a labelled checkbox. The caller owns `checked`. */
import type { Html } from "effect/ui/html";
import { Checkbox } from "effect/ui/kit";
import { Icon } from "../icons.ts";

export interface PbCheckboxOptions<M> {
  readonly key?: string | undefined;
  readonly checked: boolean;
  readonly label: string;
  readonly name?: string | undefined;
  readonly disabled?: boolean | undefined;
  /** Keeps the label for screen readers and draws no text. */
  readonly hideLabel?: boolean | undefined;
  readonly onCheckedChange: (checked: boolean) => M | undefined;
}

export const PbCheckbox = <M>(h: Html.H<M>, options: PbCheckboxOptions<M>) =>
  Checkbox(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: {
      checked: options.checked,
      disabled: options.disabled === true,
      ...(options.name === undefined ? {} : { name: options.name }),
    },
    onEmit: { Toggled: ({ checked }) => options.onCheckedChange(checked) },
    view: (checkbox) =>
      h.label
        .class("pb-checkbox-label")
        .children(
          checkbox
            .root(h.button.class("pb-checkbox"))
            .children(
              checkbox.checked &&
                checkbox.indicator(h.span).children(Icon(h, "check", { size: 12 })),
            ),
          options.hideLabel === true
            ? h.span.class("pb-sr-only").children(options.label)
            : options.label,
        ),
  });
