/** Small inline marks: `Avatar`, `Badge`, `Kbd` and `Skeleton`. */
import type { Html } from "effect/ui/html";

/** Up to two initials from a name or an email address. */
export const initials = (name: string): string => {
  const words = name
    .replace(/@.*$/u, "")
    .split(/[\s._-]+/u)
    .filter((word) => word !== "");
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : [words[0]];
  return letters
    .map((word) => (word ?? "").slice(0, 1))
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
      ...(options.src === undefined ? { "data-initials": initials(options.name) } : {}),
    })
    .children(
      options.src === undefined
        ? undefined
        : h.img.attrs({ src: options.src, alt: "", loading: "lazy", decoding: "async" }),
    );

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "destructive";

/** A pill label. The tone sets its color through `data-tone`. */
export const Badge = <M>(h: Html.H<M>, options: { readonly tone?: BadgeTone | undefined } = {}) =>
  h.span.class("pb-badge").attr("data-tone", options.tone ?? "neutral");

/** One key of a keyboard shortcut. */
export const Kbd = <M>(h: Html.H<M>) => h.kbd.class("pb-kbd");

/** A placeholder block while content loads. Chain a `style` for its size. */
export const Skeleton = <M>(h: Html.H<M>) =>
  h.span.class("pb-skeleton").attr("aria-hidden", "true");
