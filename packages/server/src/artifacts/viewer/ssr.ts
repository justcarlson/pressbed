/**
 * The server draw of the viewer chrome. The markup depends on the props alone, so the browser can
 * adopt it and the first client render is the same. A render with failures is never sent.
 */
import { Effect } from "effect";
import { HtmlServer } from "effect/ui/html";
import { ViewerApp } from "./app.ts";
import type { ViewerProps } from "./model.ts";

export interface ViewerMarkup {
  readonly html: string;
  readonly head: string;
  readonly state: string;
}

export const renderViewer = (props: ViewerProps): Effect.Effect<ViewerMarkup | undefined> =>
  HtmlServer.renderToHtml(ViewerApp, props, { includeProps: true }).pipe(
    Effect.map((rendered) =>
      rendered.failures.length > 0
        ? undefined
        : {
            html: rendered.html,
            head: rendered.head,
            state: HtmlServer.serializeState(rendered.state),
          },
    ),
  );
