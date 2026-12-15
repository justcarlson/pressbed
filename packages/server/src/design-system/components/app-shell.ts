/**
 * `AppShell`: the page frame. One sticky header bar holds the mark, the section links, the command
 * trigger and an account slot. A drill-down page adds a breadcrumb strip that scrolls with the
 * content, at the top of the 1200px main column.
 */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Icon, PressbedMark } from "../icons.ts";
import { Kbd } from "./avatar.ts";
import { Breadcrumb, type BreadcrumbItem } from "./breadcrumb.ts";
import { Button } from "./button.ts";

export interface SubnavItem {
  readonly label: string;
  readonly href: string;
  readonly current?: boolean | undefined;
}

export interface AppShellOptions<M, A extends View.Children<M>, C extends View.Children<M>> {
  readonly homeHref?: string | undefined;
  /** The trail of a drill-down page. It is not sticky: it scrolls away with the content. */
  readonly breadcrumb?: ReadonlyArray<BreadcrumbItem> | undefined;
  /** Sent when the user presses the command trigger. Without it, no trigger is drawn. */
  readonly onCommand?: M | undefined;
  /** The account menu, or a sign-in link. */
  readonly account?: A | undefined;
  /** The section links, drawn in the header bar right after the mark. */
  readonly subnav?: ReadonlyArray<SubnavItem> | undefined;
  readonly children?: C | undefined;
}

export const AppShell = <M, A extends View.Children<M> = [], C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: AppShellOptions<M, A, C>,
) => {
  const { breadcrumb = [], subnav = [] } = options;
  return h.div.class("pb-shell").children(
    // First in tab order. It lets a keyboard user skip the header.
    h.a.class("pb-skip").attr("href", "#main").children("Skip to content"),
    h.header.class("pb-header").children(
      h.div.class("pb-container pb-header-bar").children(
        h.a
          .class("pb-mark")
          .attrs({ href: options.homeHref ?? "/dashboard", "aria-label": "Pressbed home" })
          .children(PressbedMark(h, { label: "Pressbed" })),
        subnav.length > 0 &&
          h.nav
            .class("pb-subnav pb-subnav-inline")
            .attr("aria-label", "Sections")
            .children(
              subnav.map((item) =>
                h.a
                  .attrs({
                    href: item.href,
                    "aria-current": item.current === true ? "page" : undefined,
                  })
                  .children(item.label),
              ),
            ),
        h.div.class("pb-header-actions").children(
          options.onCommand !== undefined &&
            Button(h, { variant: "secondary", size: "sm", onPress: options.onCommand })
              .class("pb-command-trigger")
              .attrs({ "aria-label": "Search commands", "aria-keyshortcuts": "Meta+K Control+K" })
              .children(
                // A command glyph, not a magnifier: the page below has its own search field.
                Icon(h, "command"),
                h.span.class("pb-command-label").children("Search…"),
                // Both labels render; the entry script sets `data-platform="mac"` to pick one.
                Kbd(h).class("pb-kbd-mac").children("⌘K"),
                Kbd(h).class("pb-kbd-pc").children("Ctrl K"),
              ),
          options.account,
        ),
      ),
    ),
    h.main
      .class("pb-main")
      .attrs({ id: "main", tabindex: "-1" })
      .children(
        h.div
          .class("pb-container")
          .children(
            breadcrumb.length > 0 &&
              h.div.class("pb-page-crumb").children(Breadcrumb(h, { items: breadcrumb })),
            options.children,
          ),
      ),
  );
};
