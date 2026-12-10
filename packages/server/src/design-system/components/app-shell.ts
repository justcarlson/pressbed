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
  readonly children?: C | undefined;
}

export const AppShell = <M, A extends View.Children<M> = [], C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: AppShellOptions<M, A, C>,
) =>
  h.div.class("pb-shell").children(
    // First in tab order. It lets a keyboard user skip the header and sub-nav.
    h.a.class("pb-skip").attr("href", "#main").children("Skip to content"),
    h.header.class("pb-header").children(
      h.div.class("pb-container pb-header-bar").children(
        h.a
          .class("pb-mark")
          .attrs({ href: options.homeHref ?? "/dashboard", "aria-label": "Pressbed home" })
          .children(PressbedMark(h, { label: "Pressbed" })),
        h.div
          .class("pb-header-crumbs")
          .children(
            options.breadcrumb === undefined || options.breadcrumb.length === 0
              ? undefined
              : Breadcrumb(h, { items: options.breadcrumb }),
          ),
        h.div.class("pb-header-actions").children(
          options.onCommand === undefined
            ? undefined
            : Button(h, { variant: "secondary", size: "sm", onPress: options.onCommand })
                .class("pb-command-trigger")
                .attrs({
                  "aria-label": "Search commands",
                  "aria-keyshortcuts": "Meta+K Control+K",
                })
                .children(
                  Icon(h, "search"),
                  h.span.class("pb-command-label").children("Search…"),
                  // Both labels render; the entry script sets `data-platform="mac"` to pick one.
                  Kbd(h).class("pb-kbd-mac").children("⌘K"),
                  Kbd(h).class("pb-kbd-pc").children("Ctrl K"),
                ),
          options.account,
        ),
      ),
      options.subnav === undefined || options.subnav.length === 0
        ? undefined
        : h.nav
            .class("pb-subnav")
            .attr("aria-label", "Sections")
            .children(
              h.div
                .class("pb-container")
                .children(
                  options.subnav.map((item) =>
                    h.a
                      .attrs(
                        item.current === true
                          ? { href: item.href, "aria-current": "page" }
                          : { href: item.href },
                      )
                      .children(item.label),
                  ),
                ),
            ),
    ),
    h.main
      .class("pb-main")
      .attrs({ id: "main", tabindex: "-1" })
      .children(h.div.class("pb-container").children(options.children)),
  );
