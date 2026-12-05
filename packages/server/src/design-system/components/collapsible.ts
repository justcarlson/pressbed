/** `PbCollapsible`: a disclosure that shows and hides one panel. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Collapsible } from "effect/ui/kit";
import { Icon } from "../icons.ts";

export interface PbCollapsibleOptions<M, C extends View.Children<M>> {
  readonly key?: string | undefined;
  readonly open: boolean;
  readonly trigger: string;
  /** A count after the label, in the same tabular style as the group heads. */
  readonly count?: number | undefined;
  readonly onOpenChange: (open: boolean) => M | undefined;
  readonly children?: C | undefined;
}

export const PbCollapsible = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbCollapsibleOptions<M, C>,
) =>
  Collapsible(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    props: { open: options.open },
    onEmit: {
      Toggled: ({ open }) => options.onOpenChange(open),
      Settled: () => undefined,
    },
    view: (collapsible) =>
      collapsible.root(h.div.class("pb-collapsible")).children(
        collapsible
          .trigger(
            h.button
              .class("pb-button pb-collapsible-trigger")
              .attrs({ "data-variant": "ghost", "data-size": "sm" }),
          )
          .children(
            Icon(h, "chevronRight"),
            options.trigger,
            // The space keeps the accessible name "Favorites 4"; flex layout drops it visually.
            options.count === undefined ? undefined : " ",
            options.count === undefined
              ? undefined
              : h.span.class("pb-tabular").children(String(options.count)),
          ),
        collapsible.panel(h.div.class("pb-collapsible-panel"))?.children(options.children),
      ),
  });
