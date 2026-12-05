/** `Avatar`: a round image of a person, or their initials. */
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

/** The avatar names itself with `role="img"`; the image inside it is decorative. */
export const Avatar = <M>(h: Html.H<M>, options: AvatarOptions) =>
  h.span
    .class("pb-avatar")
    .attrs({ role: "img", "aria-label": options.name, title: options.name })
    .children(
      options.src === undefined
        ? h.span.attr("aria-hidden", "true").children(initials(options.name))
        : h.img.attrs({ src: options.src, alt: "", loading: "lazy", decoding: "async" }),
    );
