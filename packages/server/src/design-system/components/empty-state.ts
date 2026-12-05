/** `EmptyState`: what a list shows when it has nothing, and what to do next. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";
import { CodeBlock } from "./code-block.ts";

export interface EmptyStateOptions<M, C extends View.Children<M>> {
  readonly icon?: IconName | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  /** The next step, such as a primary button. */
  readonly actions?: C | undefined;
  /** A terminal command shown under the actions in a `CodeBlock`, after "Or run". */
  readonly command?: string | undefined;
  /** Sent when the command's copy button is pressed. Without it the block has no copy button. */
  readonly onCopyCommand?: M | undefined;
  readonly commandCopied?: boolean | undefined;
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
      options.actions !== undefined &&
        h.div.class("pb-dialog-actions pb-empty-actions").children(options.actions),
      options.command !== undefined &&
        h.div.class("pb-empty-command").children(
          h.p.class("pb-empty-hint").children("Or run"),
          CodeBlock(h, {
            code: options.command,
            prompt: true,
            label: "Connect command",
            copied: options.commandCopied,
            onCopy: options.onCopyCommand,
          }),
        ),
    );
