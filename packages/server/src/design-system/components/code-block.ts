/**
 * `CodeBlock`: monospace text that scrolls sideways, with a copy button in its own column at the
 * right, centered on the text. A shell
 * line can show a `$` prompt that selection and copy skip. The caller copies on `onCopy`, then sets
 * `copied` to show the check mark.
 */
import type { Html } from "effect/ui/html";
import { IconButton } from "./button.ts";

export interface CodeBlockOptions<M> {
  readonly code: string;
  readonly language?: string | undefined;
  /** Shows a `$` before each line that selection skips. */
  readonly prompt?: boolean | undefined;
  readonly copied?: boolean | undefined;
  readonly onCopy?: M | undefined;
  readonly label?: string | undefined;
}

export const CodeBlock = <M>(h: Html.H<M>, options: CodeBlockOptions<M>) => {
  const lines = options.code.split("\n");
  const copied = options.copied === true;
  return h.figure
    .class("pb-code")
    .attrs({
      "data-language": options.language,
      "aria-label": options.label,
    })
    .children(
      h.pre
        .attr("tabindex", "0")
        .children(
          h.code.children(
            lines.flatMap((line, index) => [
              options.prompt === true &&
                h.span.class("pb-code-prompt").attr("aria-hidden", "true").children("$ "),
              index < lines.length - 1 ? `${line}\n` : line,
            ]),
          ),
        ),
      options.onCopy !== undefined &&
        IconButton(h, {
          icon: copied ? "check" : "copy",
          label: copied ? "Copied" : "Copy code",
          size: "sm",
          onPress: options.onCopy,
        })
          .class("pb-code-copy")
          .attr("data-copied", copied ? "" : undefined),
    );
};
