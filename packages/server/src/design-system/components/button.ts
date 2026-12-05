/** `Button` and `IconButton`: the kit's button with the Pressbed look, styled by `data-*`. */
import type { Html } from "effect/ui/html";
import { Button as KitButton } from "effect/ui/kit";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";

export type ButtonVariant =
  | "secondary"
  | "primary"
  | "ghost"
  | "destructive"
  | "destructive-outline";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonOptions<M> {
  readonly variant?: ButtonVariant | undefined;
  readonly size?: ButtonSize | undefined;
  readonly disabled?: boolean | undefined;
  readonly type?: "button" | "submit" | "reset" | undefined;
  /** The message a press sends. Chain no click handler of your own when you set it. */
  readonly onPress?: M | undefined;
}

/** A button builder. Chain children, classes and attributes onto it. */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions<M> = {}) =>
  KitButton(h, {
    element: h.button.class("pb-button").attrs({
      "data-variant": options.variant ?? "secondary",
      "data-size": options.size ?? "md",
    }),
    props: { disabled: options.disabled === true, type: options.type ?? "button" },
    onPress: options.onPress,
  });

export interface IconButtonOptions<M> extends ButtonOptions<M> {
  readonly icon: IconName;
  /** The accessible name. An icon button has no visible text. */
  readonly label: string;
}

/** A square button that shows one icon and names itself with `aria-label`. */
export const IconButton = <M>(h: Html.H<M>, options: IconButtonOptions<M>) =>
  Button(h, { variant: "ghost", ...options })
    .class("pb-icon-button")
    .attrs({ "aria-label": options.label, title: options.label })
    .children(Icon(h, options.icon));
