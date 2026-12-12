/** `Breadcrumb`: the path to the current page. The last item is the current page. */
import type { Html } from "effect/ui/html";
import { Icon } from "../icons.ts";

export interface BreadcrumbItem {
  readonly label: string;
  readonly href?: string | undefined;
}

export const Breadcrumb = <M>(
  h: Html.H<M>,
  options: { readonly items: ReadonlyArray<BreadcrumbItem> },
) =>
  h.nav
    .class("pb-breadcrumb")
    .attr("aria-label", "Breadcrumb")
    .children(
      h.ol.children(
        options.items.map((item, index) => {
          const last = index === options.items.length - 1;
          return h.li.children(
            index > 0 && Icon(h, "chevronRight"),
            last || item.href === undefined
              ? h.span.attr("aria-current", last ? "page" : undefined).children(item.label)
              : h.a.attr("href", item.href).children(item.label),
          );
        }),
      ),
    );
