/** `PbCollapsible`: a disclosure that shows and hides one panel. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Collapsible } from "effect/ui/kit";
import { Icon } from "../icons.ts";
import { type Controlled, buttonElement, defined } from "./button.ts";

export interface PbCollapsibleOptions<M, C extends View.Children<M>> extends Controlled<M> {
  readonly trigger: string;
  /** A count after the label, in the same tabular style as the group heads. */
  readonly count?: number | undefined;
  readonly children?: C | undefined;
}

export const PbCollapsible = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbCollapsibleOptions<M, C>,
) =>
  Collapsible(h, {
    ...defined({ key: options.key }),
    props: { open: options.open },
    onEmit: {
      Toggled: ({ open }) => options.onOpenChange(open),
      Settled: () => undefined,
    },
    view: (collapsible) =>
      collapsible.root(h.div.class("pb-collapsible")).children(
        collapsible
          .trigger(
            buttonElement(h, { variant: "ghost", size: "sm" }).class("pb-collapsible-trigger"),
          )
          .children(
            Icon(h, "chevronRight"),
            options.trigger,
            // The space keeps the accessible name "Favorites 4"; flex layout drops it visually.
            options.count !== undefined && [
              " ",
              h.span.class("pb-tabular").children(String(options.count)),
            ],
          ),
        collapsible.panel(h.div.class("pb-collapsible-panel"))?.children(options.children),
      ),
  });
