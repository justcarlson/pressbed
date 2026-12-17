/// <reference lib="dom" />
/**
 * The live feed of one open artifact: server-sent events with a long-poll fallback. Both carry the
 * frame lease, so a revoked lease ends the feed for this reader alone. Every event reaches
 * `onEvent`; presence rides the same stream as the `here` event.
 */
import { Option, Schema } from "effect";

const WireEvent = Schema.Struct({
  seq: Schema.Number,
  time: Schema.String,
  a: Schema.String,
  type: Schema.String,
  by: Schema.String,
  data: Schema.Unknown,
});
export type WireEvent = typeof WireEvent.Type;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(WireEvent));
const decodeWire = Schema.decodeUnknownOption(WireEvent);
const PollBody = Schema.Struct({
  events: Schema.optional(Schema.Array(Schema.Unknown)),
  nextSeq: Schema.optional(Schema.Number),
  revoked: Schema.optional(Schema.Boolean),
});
const decodePoll = Schema.decodeUnknownOption(PollBody);

const EVENT_TYPES = ["doc", "version", "meta", "delete", "here", "resync"] as const;
const POLL_RETRY_MS = 30_000;

export interface Feed {
  readonly close: () => void;
}

export interface FeedOptions {
  readonly ref: string;
  readonly jti: string;
  readonly onEvent: (event: WireEvent) => void;
  readonly onRevoked: () => void;
  /** For tests: the stream factory and the poll transport. */
  readonly open?: ((url: string) => EventSource) | undefined;
  readonly transport?: typeof window.fetch | undefined;
}

export const watchEvents = (options: FeedOptions): Feed => {
  const query = `a=${encodeURIComponent(options.ref)}&lease=${encodeURIComponent(options.jti)}`;
  const transport = options.transport ?? ((...args) => window.fetch(...args));
  let last = "";
  let done = false;
  const closers: Array<() => void> = [];

  const revoked = (): void => {
    if (done) {
      return;
    }
    done = true;
    for (const close of closers) {
      close();
    }
    options.onRevoked();
  };

  const poll = (): void => {
    if (done) {
      return;
    }
    const since = last === "" ? "" : `since=${encodeURIComponent(last)}&`;
    void transport(`/api/events/poll?${since}${query}`, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    })
      .then((response): Promise<unknown> | undefined => {
        if (response.status === 404) {
          // The server knows no such lease for this reader: it was revoked, or the artifact is gone.
          revoked();
          return undefined;
        }
        return response.ok ? response.json() : undefined;
      })
      .then(
        (body: unknown) => {
          if (done) {
            return;
          }
          const reply = Option.getOrUndefined(decodePoll(body));
          if (reply?.revoked === true) {
            revoked();
            return;
          }
          for (const raw of reply?.events ?? []) {
            const event = Option.getOrUndefined(decodeWire(raw));
            if (event !== undefined) {
              last = String(event.seq);
              options.onEvent(event);
            }
          }
          if (reply?.nextSeq !== undefined) {
            last = String(reply.nextSeq);
            poll();
            return;
          }
          window.setTimeout(poll, POLL_RETRY_MS);
        },
        () => window.setTimeout(poll, POLL_RETRY_MS),
      );
  };

  const url = `/api/events?${query}&here`;
  const stream = options.open === undefined ? new EventSource(url) : options.open(url);
  closers.push(() => stream.close());
  stream.addEventListener("revoked", revoked);
  for (const type of EVENT_TYPES) {
    stream.addEventListener(type, (message) => {
      const raw = (message as MessageEvent<unknown>).data;
      const event = Option.getOrUndefined(decodeEvent(raw));
      if (event === undefined) {
        return;
      }
      if (type !== "here" && (message as MessageEvent).lastEventId !== "") {
        last = (message as MessageEvent).lastEventId;
      }
      options.onEvent(event);
    });
  }
  stream.addEventListener("error", () => {
    // The browser retries by itself until it gives up and closes the stream.
    if (stream.readyState === EventSource.CLOSED) {
      poll();
    }
  });
  return {
    close: () => {
      done = true;
      stream.close();
    },
  };
};
