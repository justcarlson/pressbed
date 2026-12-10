/** `Button`, `IconButton` and their link twins: the kit's button with the Pressbed look, styled by `data-*`. */
import type { Html } from "effect/ui/html";
import { Button as KitButton } from "effect/ui/kit";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";
import type { PbOption } from "./select.ts";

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
  /** A busy button keeps its size and focus, shows a spinner and ignores presses. */
  readonly loading?: boolean | undefined;
  readonly type?: "button" | "submit" | "reset" | undefined;
  /** The message a press sends. Chain no click handler of your own when you set it. */
  readonly onPress?: M | undefined;
}

type Look<M> = Pick<ButtonOptions<M>, "variant" | "size">;

const lookAttrs = <M>(options: Look<M>) => ({
  "data-variant": options.variant ?? "secondary",
  "data-size": options.size ?? "md",
});

/** Drops the `undefined` fields, for kit options with exact optional properties. */
export const defined = <T extends Record<string, unknown>>(record: T) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as {
    readonly [K in keyof T]?: Exclude<T[K], undefined>;
  };

/** The fields of a controlled overlay: the caller owns `open` and answers each request to change it. */
export interface Controlled<M> {
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => M | undefined;
}

/** Answers the kit's open and close requests through `onOpenChange`, and ignores `Settled`. */
export const openChangeEmits = <M>(
  onOpenChange: (open: boolean, reason: string) => M | undefined,
) => ({
  RequestedOpen: () => onOpenChange(true, "trigger-press"),
  RequestedClose: ({ reason }: { readonly reason: string }) => onOpenChange(false, reason),
  Settled: () => undefined,
});

/** List options as the kit takes them: `disabled` only when it is set. */
export const kitItems = (items: ReadonlyArray<PbOption>) =>
  items.map(({ value, label, disabled }) =>
    disabled === true ? { value, label, disabled } : { value, label },
  );

/** The Pressbed button element, for a kit slot (a toast action) that takes an `element`. */
export const buttonElement = <M>(
  h: Html.H<M>,
  options: Pick<ButtonOptions<M>, "variant" | "size" | "loading"> = {},
) =>
  h.button.class("pb-button").attrs({
    ...lookAttrs(options),
    ...(options.loading === true ? { "data-loading": "", "aria-busy": "true" } : {}),
  });

/** A button builder. Chain children, classes and attributes onto it. */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions<M> = {}) => {
  const loading = options.loading === true;
  return KitButton(h, {
    element: buttonElement(h, options),
    props: {
      disabled: options.disabled === true || loading,
      focusableWhenDisabled: loading,
      type: options.type ?? "button",
    },
    onPress: options.onPress,
  });
};

/** A link that looks like a button: for navigation, never for an action. */
export const LinkButton = <M>(h: Html.H<M>, options: Look<M> & { readonly href: string }) =>
  h.a.class("pb-button").attrs({ href: options.href, ...lookAttrs(options) });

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

/** A square link that shows one icon and names itself with `aria-label`. */
export const IconLinkButton = <M>(
  h: Html.H<M>,
  options: Look<M> & { readonly href: string; readonly icon: IconName; readonly label: string },
) =>
  LinkButton(h, { variant: "ghost", ...options })
    .class("pb-icon-button")
    .attrs({ "aria-label": options.label, title: options.label })
    .children(Icon(h, options.icon));
