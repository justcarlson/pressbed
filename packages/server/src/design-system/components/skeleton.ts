/** `Skeleton`: a placeholder block while content loads. Chain a `style` for its size. */
import type { Html } from "effect/ui/html";

export const Skeleton = <M>(h: Html.H<M>) =>
  h.span.class("pb-skeleton").attr("aria-hidden", "true");
