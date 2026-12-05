/** `Badge` and `Kbd`: small inline labels. */
import type { Html } from "effect/ui/html";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "destructive";

/** A pill label. The tone sets its color through `data-tone`. */
export const Badge = <M>(h: Html.H<M>, options: { readonly tone?: BadgeTone | undefined } = {}) =>
  h.span.class("pb-badge").attr("data-tone", options.tone ?? "neutral");

/** One key of a keyboard shortcut. */
export const Kbd = <M>(h: Html.H<M>) => h.kbd.class("pb-kbd");
