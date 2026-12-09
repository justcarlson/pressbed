/**
 * Bounded Effect `Cache`-backed PNG preview-card renderer service.
 *
 * Keys rendered cards by `(rendererVersion, title, host, subtitle, versionLabel)` so burst
 * link-unfurl crawlers reuse a deterministic 1200x630 PNG without re-rasterizing on every request.
 * The lookup dispatches on the key's `rendererVersion` through a closed registry, so a renderer
 * never serves bytes cached for another one. HTTP responses keep `Cache-Control: private, no-store`
 * so private draft titles never sit in shared caches.
 *
 * `pressbed-v3` is the default; `pressbed-v2` and `classic-v1` stay as rollbacks. The server picks
 * the renderer; no request input can change it.
 */
import { PreviewPng, PreviewPngV2, PreviewPngV3 } from "@pressbed/core";
import { Cache, Context, Data, Effect, Layer } from "effect";

export type PreviewRendererVersion = PreviewPngV2.PreviewRendererVersion;

export const PREVIEW_CARD_RENDERER_VERSION: PreviewRendererVersion = "pressbed-v3";
export const DEFAULT_PREVIEW_CARD_CAPACITY = 256;

/** What a card shows. `subtitle` and `versionLabel` are used by `pressbed-v2` only. */
export interface PreviewCardInput {
  readonly title: string;
  readonly host: string;
  readonly kind?: PreviewPngV3.PreviewCardKind | undefined;
  readonly subtitle?: string | undefined;
  readonly versionLabel?: string | undefined;
}

export class PreviewCardKey extends Data.Class<{
  readonly rendererVersion: PreviewRendererVersion;
  readonly kind: PreviewPngV3.PreviewCardKind;
  readonly title: string;
  readonly host: string;
  readonly subtitle: string;
  readonly versionLabel: string;
}> {}

type CardRenderer = (card: PreviewCardInput) => Uint8Array;

/** Every renderer a server can run. `classic-v1` draws title and host; `pressbed-v3` draws Horizon. */
const DEFAULT_RENDERERS: Readonly<Record<PreviewRendererVersion, CardRenderer>> = {
  "classic-v1": (card) => PreviewPng.previewPng(card.title, card.host),
  "pressbed-v2": (card) => PreviewPngV2.previewPngV2(card),
  "pressbed-v3": (card) =>
    PreviewPngV3.previewPngV3(
      card.kind === "encrypted"
        ? { kind: "encrypted" }
        : { kind: card.kind ?? "draft", title: card.title },
    ),
};

export interface PreviewCardOptions {
  readonly capacity?: number | undefined;
  /** The renderer used when a call names none. Defaults to `pressbed-v3`. */
  readonly rendererVersion?: PreviewRendererVersion | undefined;
  /** Replace a renderer, for tests. */
  readonly renderers?: Partial<Readonly<Record<PreviewRendererVersion, CardRenderer>>> | undefined;
}

export interface PreviewCardShape {
  /** Render (or return cached) 1200x630 PNG bytes for the card. */
  readonly render: (
    card: PreviewCardInput,
    rendererVersion?: PreviewRendererVersion | undefined,
  ) => Effect.Effect<Uint8Array>;
}

export class PreviewCard extends Context.Service<PreviewCard, PreviewCardShape>()(
  "@pressbed/server/PreviewCard",
) {
  static readonly make = (options: PreviewCardOptions = {}): Effect.Effect<PreviewCardShape> =>
    Effect.gen(function* () {
      const capacity = Math.max(1, options.capacity ?? DEFAULT_PREVIEW_CARD_CAPACITY);
      const defaultRendererVersion = options.rendererVersion ?? PREVIEW_CARD_RENDERER_VERSION;
      const renderers = { ...DEFAULT_RENDERERS, ...options.renderers };
      const cache = yield* Cache.make({
        capacity,
        lookup: (key: PreviewCardKey) =>
          Effect.sync(() =>
            renderers[key.rendererVersion]({
              title: key.title,
              host: key.host,
              kind: key.kind,
              subtitle: key.subtitle,
              versionLabel: key.versionLabel,
            }),
          ),
      });
      const render = (
        card: PreviewCardInput,
        rendererVersion: PreviewRendererVersion = defaultRendererVersion,
      ): Effect.Effect<Uint8Array> => {
        const kind = card.kind ?? "draft";
        const isV3 = rendererVersion === "pressbed-v3";
        return Cache.get(
          cache,
          new PreviewCardKey({
            rendererVersion,
            kind: isV3 ? kind : "draft",
            title: isV3 && kind === "encrypted" ? "" : card.title,
            host: isV3 ? "" : card.host,
            subtitle: isV3 ? "" : (card.subtitle ?? ""),
            versionLabel: isV3 ? "" : (card.versionLabel ?? ""),
          }),
        );
      };
      return PreviewCard.of({ render });
    });

  static readonly layer = Layer.effect(PreviewCard, PreviewCard.make());

  static readonly layerWith = (options: PreviewCardOptions) =>
    Layer.effect(PreviewCard, PreviewCard.make(options));
}
