/** `Input`: the kit's controlled text input with the Pressbed look. */
import type { Html } from "effect/ui/html";
import { Input as KitInput } from "effect/ui/kit";

export interface InputOptions<M> {
  readonly value: string;
  readonly placeholder?: string | undefined;
  readonly type?: "text" | "search" | "email" | "url" | "password" | undefined;
  readonly disabled?: boolean | undefined;
  readonly invalid?: boolean | undefined;
  readonly label?: string | undefined;
  readonly onUpdate?: ((value: string) => M | undefined) | undefined;
}

/** A text input builder. The caller owns the value. */
export const Input = <M>(h: Html.H<M>, options: InputOptions<M>) => {
  const { onUpdate } = options;
  return KitInput(h, {
    element: h.input.class("pb-input").attrs({
      type: options.type ?? "text",
      placeholder: options.placeholder,
      "aria-label": options.label,
      "aria-invalid": options.invalid === true ? "true" : undefined,
    }),
    props: { value: options.value, disabled: options.disabled === true },
    onUpdate: onUpdate === undefined ? undefined : ({ value }) => onUpdate(value),
  });
};
