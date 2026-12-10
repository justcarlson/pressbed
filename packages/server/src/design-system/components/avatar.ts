/** Small inline marks: `Avatar`, `Badge` and `Kbd`. */
import type { Html } from "effect/ui/html";

/** Up to two initials from a name or an email address: the first word and, if any, the last. */
export const initials = (name: string): string => {
  const words = name
    .replace(/@.*$/u, "")
    .split(/[\s._-]+/u)
    .filter((word) => word !== "");
  return [...words.slice(0, 1), ...words.slice(1).slice(-1)]
    .map((word) => word.charAt(0))
    .join("")
    .toUpperCase();
};

export interface AvatarOptions {
  readonly name: string;
  readonly src?: string | undefined;
}

/**
 * The avatar names itself with `role="img"`; the image inside it is decorative. The initials are
 * drawn from `data-initials`, so they are no text node: a button that holds an avatar keeps its
 * label as the first text.
 */
export const Avatar = <M>(h: Html.H<M>, options: AvatarOptions) =>
  h.span
    .class("pb-avatar")
    .attrs({
      role: "img",
      "aria-label": options.name,
      title: options.name,
      "data-initials": options.src === undefined ? initials(options.name) : undefined,
    })
    .children(
      options.src !== undefined &&
        h.img.attrs({ src: options.src, alt: "", loading: "lazy", decoding: "async" }),
    );

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "destructive";

/** A pill label. The tone sets its color through `data-tone`. */
export const Badge = <M>(h: Html.H<M>, options: { readonly tone?: BadgeTone | undefined } = {}) =>
  h.span.class("pb-badge").attr("data-tone", options.tone ?? "neutral");

/** One key of a keyboard shortcut. */
export const Kbd = <M>(h: Html.H<M>) => h.kbd.class("pb-kbd");
