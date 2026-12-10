/** `PbTabs`: an underline tab list over one panel. Only the active panel is drawn. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Tabs } from "effect/ui/kit";
import { defined } from "./button.ts";
import type { PbOption } from "./select.ts";

/** A tab has the same fields as a list option. */
export type PbTab = PbOption;

export interface PbTabsOptions<M, C extends View.Children<M>> {
  readonly key?: string | undefined;
  readonly value: string;
  readonly tabs: ReadonlyArray<PbTab>;
  readonly label: string;
  readonly onSelect: (value: string) => M | undefined;
  /** The active panel's content. */
  readonly children?: C | undefined;
}

export const PbTabs = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbTabsOptions<M, C>,
) =>
  Tabs(h, {
    ...defined({ key: options.key }),
    props: {
      value: options.value,
      tabs: options.tabs.map((tab) =>
        tab.disabled === true ? { value: tab.value, disabled: true } : { value: tab.value },
      ),
    },
    onEmit: { Selected: ({ value }) => options.onSelect(value) },
    view: (tabs) =>
      tabs.root(h.div.class("pb-tabs")).children(
        tabs
          .list(h.div.class("pb-tabs-list").attr("aria-label", options.label))
          .children(
            options.tabs.map((tab) =>
              tabs.tab({ element: h.button.class("pb-tab"), value: tab.value }).children(tab.label),
            ),
          ),
        options.tabs.map((tab) =>
          tabs
            .panel({ element: h.div.class("pb-tab-panel"), value: tab.value })
            ?.children(tab.value === options.value && options.children),
        ),
      ),
  });
