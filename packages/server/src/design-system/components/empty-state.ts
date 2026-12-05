/** `EmptyState`: what a list shows when it has nothing, and what to do next. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";

export interface EmptyStateOptions<M, C extends View.Children<M>> {
  readonly icon?: IconName | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  /** The next step, such as a primary button. */
  readonly actions?: C | undefined;
  /** A terminal command shown under the actions as "Or run `command`". */
  readonly command?: string | undefined;
}

export const EmptyState = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: EmptyStateOptions<M, C>,
) =>
  h.div
    .class("pb-empty")
    .attr("role", "status")
    .children(
      options.icon !== undefined &&
        h.span.class("pb-empty-icon").children(Icon(h, options.icon, { size: 20 })),
      h.h3.children(options.title),
      options.description !== undefined && h.p.children(options.description),
      options.actions !== undefined && h.div.class("pb-dialog-actions").children(options.actions),
      options.command !== undefined &&
        h.p.class("pb-empty-hint").children("Or run ", h.code.children(options.command)),
    );
