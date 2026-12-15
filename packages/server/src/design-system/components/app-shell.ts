/**
 * `AppShell`: the page frame. A sticky header holds the mark, a breadcrumb, the command trigger
 * and an account slot. An optional underline sub-nav sits below it, then the 1200px main column.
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
  readonly breadcrumb?: ReadonlyArray<BreadcrumbItem> | undefined;
  /** Sent when the user presses the command trigger. Without it, no trigger is drawn. */
  readonly onCommand?: M | undefined;
  /** The account menu, or a sign-in link. */
  readonly account?: A | undefined;
  readonly subnav?: ReadonlyArray<SubnavItem> | undefined;
  /**
   * Draw the sub-nav inside the header bar, right after the mark, and skip the breadcrumb. The
   * page then has one sticky bar. Without it the sub-nav is a slim row below the bar and the
   * breadcrumb stays: drill-down pages need the trail.
   */
  readonly subnavInline?: boolean | undefined;
  readonly children?: C | undefined;
}

const subnavLinks = <M>(h: Html.H<M>, subnav: ReadonlyArray<SubnavItem>) =>
  subnav.map((item) =>
    h.a
      .attrs({
        href: item.href,
        "aria-current": item.current === true ? "page" : undefined,
      })
      .children(item.label),
  );

export const AppShell = <M, A extends View.Children<M> = [], C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: AppShellOptions<M, A, C>,
) => {
  const { breadcrumb = [], subnav = [] } = options;
  const inline = options.subnavInline === true && subnav.length > 0;
  return h.div.class("pb-shell").children(
    // First in tab order. It lets a keyboard user skip the header and sub-nav.
    h.a.class("pb-skip").attr("href", "#main").children("Skip to content"),
    h.header.class("pb-header").children(
      h.div.class("pb-container pb-header-bar").children(
        h.a
          .class("pb-mark")
          .attrs({ href: options.homeHref ?? "/dashboard", "aria-label": "Pressbed home" })
          .children(PressbedMark(h, { label: "Pressbed" })),
        inline
          ? h.nav
              .class("pb-subnav pb-subnav-inline")
              .attr("aria-label", "Sections")
              .children(subnavLinks(h, subnav))
          : h.div
              .class("pb-header-crumbs")
              .children(breadcrumb.length > 0 && Breadcrumb(h, { items: breadcrumb })),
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
      subnav.length > 0 &&
        !inline &&
        h.nav
          .class("pb-subnav")
          .attr("aria-label", "Sections")
          .children(h.div.class("pb-container").children(subnavLinks(h, subnav))),
    ),
    h.main
      .class("pb-main")
      .attrs({ id: "main", tabindex: "-1" })
      .children(h.div.class("pb-container").children(options.children)),
  );
};
