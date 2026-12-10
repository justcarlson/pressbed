/** `PbDrawer`: a sheet from the bottom on phones and from the right on wider screens. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Drawer } from "effect/ui/kit";
import { Button, IconButton, defined, openChangeEmits } from "./button.ts";
import type { PbDialogOptions } from "./dialog.ts";

export type PbDrawerOptions<M, C extends View.Children<M>> = Pick<
  PbDialogOptions<M, C, []>,
  "key" | "open" | "title" | "description" | "trigger" | "onOpenChange" | "children"
>;

export const PbDrawer = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: PbDrawerOptions<M, C>,
) =>
  Drawer(h, {
    ...defined({ key: options.key }),
    props: { open: options.open },
    onEmit: { ...openChangeEmits(options.onOpenChange), Snapped: () => undefined },
    view: (drawer) =>
      h.div.class("pb-dialog-root").children(
        options.trigger !== undefined && drawer.trigger(Button(h)).children(options.trigger),
        drawer.portal(h.div)?.children(
          drawer.backdrop(h.div.class("pb-backdrop")),
          drawer.viewport(h.div.class("pb-drawer-viewport")).children(
            drawer.popup(h.div.class("pb-drawer")).children(
              // A grab bar that shows on the phone sheet only; CSS hides it on the side panel.
              h.div.class("pb-drawer-handle").attr("aria-hidden", "true"),
              h.div
                .class("pb-drawer-header")
                .children(
                  drawer.title(h.h2.class("pb-dialog-title")).children(options.title),
                  drawer.close(IconButton(h, { icon: "x", label: "Close", size: "sm" })),
                ),
              options.description !== undefined &&
                drawer
                  .description(h.p.class("pb-dialog-description"))
                  .children(options.description),
              // Content opts out of drag-to-dismiss, so selecting text in it does not move the sheet.
              drawer.content(h.div.class("pb-drawer-content")).children(options.children),
            ),
          ),
        ),
      ),
  });
