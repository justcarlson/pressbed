/**
 * Bounded Effect `Cache`-backed PNG preview-card renderer service.
 *
 * Keys rendered cards by `(title, host, rendererVersion)` so burst link-unfurl crawlers reuse the
 * deterministic monochrome 1200x630 PNG without re-rasterizing on every request, while HTTP
 * responses keep `Cache-Control: private, no-store` so private draft titles never sit in shared
 * caches.
 */
import { PreviewPng } from "@pressbed/core";
import { Cache, Context, Data, Effect, Layer } from "effect";

export const PREVIEW_CARD_RENDERER_VERSION = "classic-v1";
export const DEFAULT_PREVIEW_CARD_CAPACITY = 256;

export class PreviewCardKey extends Data.Class<{
  readonly title: string;
  readonly host: string;
  readonly rendererVersion: string;
}> {}

export interface PreviewCardOptions {
  readonly capacity?: number | undefined;
  readonly rendererVersion?: string | undefined;
  readonly render?: ((title: string, host: string) => Uint8Array) | undefined;
}

export interface PreviewCardShape {
  /** Render (or return cached) 1200x630 PNG bytes for `(title, host, rendererVersion)`. */
  readonly render: (
    title: string,
    host: string,
    rendererVersion?: string | undefined,
  ) => Effect.Effect<Uint8Array>;
}

export class PreviewCard extends Context.Service<PreviewCard, PreviewCardShape>()(
  "@pressbed/server/PreviewCard",
) {
  static readonly make = (options: PreviewCardOptions = {}): Effect.Effect<PreviewCardShape> =>
    Effect.gen(function* () {
      const capacity = Math.max(1, options.capacity ?? DEFAULT_PREVIEW_CARD_CAPACITY);
      const defaultRendererVersion = options.rendererVersion ?? PREVIEW_CARD_RENDERER_VERSION;
      const renderPng = options.render ?? PreviewPng.previewPng;
      const cache = yield* Cache.make({
        capacity,
        lookup: (key: PreviewCardKey) => Effect.sync(() => renderPng(key.title, key.host)),
      });
      const render = (
        title: string,
        host: string,
        rendererVersion: string = defaultRendererVersion,
      ): Effect.Effect<Uint8Array> =>
        Cache.get(cache, new PreviewCardKey({ title, host, rendererVersion }));
      return PreviewCard.of({ render });
    });

  static readonly layer = Layer.effect(PreviewCard, PreviewCard.make());

  static readonly layerWith = (options: PreviewCardOptions) =>
    Layer.effect(PreviewCard, PreviewCard.make(options));
}
