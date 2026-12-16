/** Event shapes. The wire shape never carries `was`; only the internal one does. */
import { Option, Schema } from "effect";

/** `resync` tells a client that the replay cannot be trusted: reload the state, then follow on. */
export type EventType = "doc" | "version" | "meta" | "delete" | "here" | "resync";

/** One row of `artifact_events`. */
export interface LogRow {
  readonly seq: number;
  readonly draft_id: string;
  readonly kind: string;
  readonly path: string | null;
  readonly actor: string;
  readonly payload_json: string | null;
  readonly created_at: number;
}

/** What a client reads: `{seq,time,a,type,by,data}`. */
export interface WireEvent {
  readonly seq: number;
  readonly time: string;
  readonly a: string;
  readonly type: EventType;
  readonly by: string;
  readonly data: unknown;
}

/**
 * An event inside the server. `was` is the draft and grants a `delete` event is judged against,
 * because the artifact is gone by the time anyone reads it. It is never sent.
 */
export interface RealtimeEvent extends WireEvent {
  readonly path?: string | undefined;
  readonly was?: unknown;
}

/** Drop everything but the wire fields. */
export const toWire = (event: RealtimeEvent): WireEvent => ({
  seq: event.seq,
  time: event.time,
  a: event.a,
  type: event.type,
  by: event.by,
  data: event.data,
});

const RevPayload = Schema.fromJsonString(Schema.Struct({ rev: Schema.Number }));
const HeadPayload = Schema.fromJsonString(
  Schema.Struct({ head: Schema.Number, title: Schema.String }),
);
const DeletePayload = Schema.fromJsonString(
  Schema.Struct({ head: Schema.Number, title: Schema.String, was: Schema.Unknown }),
);
const AnyJson = Schema.fromJsonString(Schema.Unknown);

const decodeRev = Schema.decodeUnknownOption(RevPayload);
const decodeHead = Schema.decodeUnknownOption(HeadPayload);
const decodeDelete = Schema.decodeUnknownOption(DeletePayload);
const decodeAny = Schema.decodeUnknownOption(AnyJson);

export const revOf = (row: LogRow): number | undefined =>
  row.payload_json === null ? undefined : Option.getOrUndefined(decodeRev(row.payload_json))?.rev;

export const headOf = (row: LogRow) =>
  row.payload_json === null ? undefined : Option.getOrUndefined(decodeHead(row.payload_json));

export const deleteOf = (row: LogRow) =>
  row.payload_json === null ? undefined : Option.getOrUndefined(decodeDelete(row.payload_json));

/** A stored document body as the value a client sees; text that is not JSON stays text. */
export const bodyValue = (body: string): unknown => Option.getOrElse(decodeAny(body), () => body);

export const isoOf = (millis: number): string => new Date(millis).toISOString();

/** The payloads the host writes for `version`, `meta` and `delete` events. */
export const headPayload = (head: number, title: string): string => JSON.stringify({ head, title });

export const deletePayload = (head: number, title: string, was: unknown): string =>
  JSON.stringify({ head, title, was });
