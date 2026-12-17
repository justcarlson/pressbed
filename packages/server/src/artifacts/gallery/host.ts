/**
 * `GalleryWrite`: the one browser call the gallery adds to `Browser`: a JSON write (`POST` or
 * `PATCH`) to the `/api` as the signed-in person, with the headers the server's browser-write gate
 * wants. The server renders with a no-op copy; tests swap in a fake.
 */
import { Context, Effect, Layer } from "effect";
import type { DetailedJson } from "../../ui/browser.ts";

const FAILED: DetailedJson = { ok: false, status: 0, data: undefined };

export interface GalleryWriteApi {
  readonly write: (
    method: "POST" | "PATCH",
    path: string,
    csrf: string,
    body: unknown,
  ) => Effect.Effect<DetailedJson>;
}

export class GalleryWrite extends Context.Service<GalleryWrite, GalleryWriteApi>()(
  "pressbed/artifacts/GalleryWrite",
) {
  /** The server renders views only: every write fails. */
  static readonly layerServer = Layer.succeed(
    GalleryWrite,
    GalleryWrite.of({ write: () => Effect.succeed(FAILED) }),
  );

  /** The real page. `prefix` is the server's base path; it leads every path. */
  static readonly live = (prefix: string): Layer.Layer<GalleryWrite> =>
    Layer.succeed(
      GalleryWrite,
      GalleryWrite.of({
        write: (method, path, csrf, body) =>
          Effect.tryPromise(async (signal) => {
            const response = await fetch(
              path.startsWith("/") && !path.startsWith(`${prefix}/`) ? `${prefix}${path}` : path,
              {
                method,
                signal,
                headers: {
                  Accept: "application/json",
                  "Content-Type": "application/json",
                  "X-Pressbed": "1",
                  "X-CSRF-Token": csrf,
                },
                credentials: "same-origin",
                cache: "no-store",
                body: JSON.stringify(body),
              },
            );
            const data: unknown = await response.json().then(
              (value: unknown) => value,
              () => undefined,
            );
            return { ok: response.ok, status: response.status, data };
          }).pipe(Effect.orElseSucceed(() => FAILED)),
      }),
    );
}
