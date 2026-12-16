/**
 * One event stream: the bytes of a `text/event-stream` response. It owns the framing, the `: ready`
 * and `: ping` comments, the one-hour rotation and the end-of-stream cleanup, so the server only
 * decides who may follow what.
 */
import { Clock, Duration, Effect } from "effect";
import type { Fiber } from "effect";

import type { RealtimeEvent, WireEvent } from "./events.ts";
import type { ArtifactHub, Memo } from "./hub.ts";

/** A ping keeps a quiet stream open through proxies and drives the access re-check. */
export const PING_EVERY = Duration.seconds(25);
/** A stream older than this ends, and the client's reconnect starts a fresh one. */
export const MAX_AGE = Duration.hours(1);

/** Chunks a slow reader may leave queued before the stream ends. */
const HIGH_WATER = 256;

export interface StreamOptions {
  readonly hub: ArtifactHub;
  /** The draft id to follow, or `undefined` for every artifact the viewer may see. */
  readonly artifact: string | undefined;
  /** Set to join the presence list of `artifact`. */
  readonly login: string | undefined;
  /** The cursor to replay past, or `undefined` to start at the live head. */
  readonly since: number | undefined;
  readonly authorize: (event: RealtimeEvent, memo: Memo) => Effect.Effect<boolean>;
  /** Whether the viewer's access still stands. Runs on each ping and on an access change. */
  readonly recheck: Effect.Effect<boolean>;
  /** Run once when the stream ends, for any reason. */
  readonly release: () => void;
  readonly pingEvery?: Duration.Input | undefined;
  readonly maxAge?: Duration.Input | undefined;
}

const encoder = new TextEncoder();

/** One event as an SSE frame. Presence has no `id`, so it never moves a client's cursor. */
export const frameOf = (event: WireEvent): string =>
  `${event.seq > 0 ? `id: ${event.seq}\n` : ""}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

export const REVOKED_FRAME = `event: revoked\ndata: ${JSON.stringify({ revoked: true })}\n\n`;

/**
 * Open a stream. The result is `undefined` while the hub drains, and `release` has run by then.
 * Cancelling the stream ends everything it started.
 */
export const openStream = (
  options: StreamOptions,
): Effect.Effect<ReadableStream<Uint8Array> | undefined> =>
  Effect.gen(function* open() {
    const run = Effect.runForkWith(yield* Effect.context<never>());
    const pingEvery = Duration.fromInputUnsafe(options.pingEvery ?? PING_EVERY);
    const maxAge = Duration.fromInputUnsafe(options.maxAge ?? MAX_AGE);
    const fibers: Array<Fiber.Fiber<unknown>> = [];
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let unsubscribe: Effect.Effect<void> = Effect.void;
    let ended = false;

    const end = (closeController: boolean): void => {
      if (ended) {
        return;
      }
      ended = true;
      for (const fiber of fibers) {
        fiber.interruptUnsafe();
      }
      run(unsubscribe);
      options.release();
      if (closeController) {
        controller?.close();
      }
    };

    const write = (text: string): void => {
      if (ended || controller === undefined) {
        return;
      }
      controller.enqueue(encoder.encode(text));
      // A reader that stopped reading must not hold the server's memory.
      if ((controller.desiredSize ?? 0) <= -HIGH_WATER) {
        end(true);
      }
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          controller = c;
        },
        cancel: () => {
          end(false);
        },
      },
      { highWaterMark: HIGH_WATER },
    );

    write(": ready\n\n");

    const subscription = yield* options.hub.subscribe(
      {
        artifact: options.artifact,
        login: options.login,
        authorize: options.authorize,
        send: (event) => {
          write(frameOf(event));
        },
        recheck: options.recheck,
        revoke: () => {
          write(REVOKED_FRAME);
          end(true);
        },
        close: Effect.sync(() => {
          write(": bye\n\n");
          end(true);
        }),
      },
      options.since,
    );
    if (subscription === undefined) {
      end(true);
      return undefined;
    }
    unsubscribe = subscription.unsubscribe;
    if (ended) {
      run(unsubscribe);
      return stream;
    }

    const started = yield* Clock.currentTimeMillis;
    fibers.push(
      run(
        Effect.forever(
          Effect.gen(function* tick() {
            yield* Effect.sleep(pingEvery);
            write(": ping\n\n");
            if (!(yield* options.recheck)) {
              write(REVOKED_FRAME);
              end(true);
            }
          }),
        ),
      ),
      run(
        Effect.gen(function* rotate() {
          const now = yield* Clock.currentTimeMillis;
          yield* Effect.sleep(
            Duration.millis(Math.max(0, Duration.toMillis(maxAge) - (now - started))),
          );
          write(": rotate\n\n");
          end(true);
        }),
      ),
    );
    return stream;
  });
