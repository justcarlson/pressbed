/**
 * Request body readers. Each one fails the route with `Early` (a ready reply) or `InvalidInput`
 * (the management dispatcher maps it to `400` with the message), like the Python original.
 */
import { Effect, Option } from "effect";
import { isUtf8 } from "node:buffer";
import { InvalidInput } from "../store/errors.ts";
import type { Doc } from "../store/util.ts";
import { MAX_CONTROL_BYTES, MAX_REQUEST_BYTES, parseJson } from "./security.ts";
import type { Ctx, Early } from "./context.ts";
import { failJson, lastValues } from "./reply.ts";
import { parseQs } from "@pressbed/themes/pyurl";
import { contentType } from "./session.ts";

export const decodeUtf8 = (raw: Uint8Array): string | undefined =>
  isUtf8(raw) ? new TextDecoder("utf-8").decode(raw) : undefined;

const isObject = (value: unknown): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const MAX_SITE_MANIFEST_BYTES = 16 * 1024 * 1024;

/**
 * The raw bytes of a large body, after the Content-Length, size and header checks. `allowEmpty`
 * returns no bytes for a missing or zero Content-Length. Fails with `Early` for every refusal.
 */
export const readLargeBody = (
  ctx: Ctx,
  options: { readonly allowEmpty?: boolean; readonly maxBytes?: number } = {},
): Effect.Effect<Uint8Array, Early> =>
  Effect.gen(function* () {
    const allowEmpty = options.allowEmpty === true;
    const maxBytes = options.maxBytes ?? MAX_REQUEST_BYTES;
    if (ctx.header("Transfer-Encoding")) {
      return yield* failJson(400, "Transfer-Encoding is not supported.");
    }
    const lengths = ctx.headerAll("Content-Length");
    if (lengths.length > 1) {
      return yield* failJson(400, "Multiple Content-Length headers are not allowed.");
    }
    const header = lengths[0];
    if (header === undefined) {
      if (allowEmpty) {
        return new Uint8Array();
      }
      return yield* failJson(411, "Content-Length is required.");
    }
    if (!/^[0-9]+$/.test(header)) {
      return yield* failJson(400, "Content-Length must contain only ASCII decimal digits.");
    }
    if (header.length > String(maxBytes).length) {
      return yield* failJson(413, "Upload body too large.");
    }
    const length = Number.parseInt(header, 10);
    if (length === 0) {
      if (allowEmpty) {
        return new Uint8Array();
      }
      return yield* failJson(400, "Content-Length must be positive.");
    }
    if (length > maxBytes) {
      return yield* failJson(413, "Upload body too large.");
    }
    return yield* Effect.catchTag(ctx.readBody(length), "BodyReadError", () =>
      failJson(400, "Upload body was incomplete."),
    );
  });

/**
 * `_read_large_json_body`: an upload or check body. `allowEmpty` returns `{}` for a missing or
 * zero Content-Length. Fails with `Early` for every refusal, including bad JSON.
 */
export const readLargeJsonBody = (
  ctx: Ctx,
  options: { readonly allowEmpty?: boolean; readonly maxBytes?: number } = {},
): Effect.Effect<Doc, Early> =>
  Effect.gen(function* () {
    const raw = yield* readLargeBody(ctx, options);
    if (raw.byteLength === 0) {
      return {};
    }
    const text = decodeUtf8(raw);
    const payload = text === undefined ? Option.none() : parseJson(text);
    if (Option.isNone(payload)) {
      return yield* failJson(400, "Request body must be valid UTF-8 JSON.");
    }
    if (!isObject(payload.value)) {
      return yield* failJson(400, "JSON payload must be an object.");
    }
    return payload.value;
  });

/**
 * `read_control_body`: a small JSON or form body of a management route. Fails with `InvalidInput`
 * (400 plus message) the way the Python original raises `ValueError`/`TypeError`.
 */
export const readControlBody = (ctx: Ctx): Effect.Effect<Doc, InvalidInput> =>
  Effect.gen(function* () {
    const lengths = ctx.headerAll("Content-Length");
    const single = lengths[0];
    if (
      lengths.length !== 1 ||
      single === undefined ||
      !/^[0-9]{1,6}$/.test(single) ||
      ctx.header("Transfer-Encoding")
    ) {
      return yield* new InvalidInput({ message: "One valid Content-Length is required." });
    }
    const size = Number.parseInt(single, 10);
    if (size > MAX_CONTROL_BYTES) {
      return yield* new InvalidInput({ message: "Request body is too large." });
    }
    const raw = yield* Effect.catchTag(ctx.readBody(size), "BodyReadError", () =>
      Effect.fail(new InvalidInput({ message: "Request body was incomplete." })),
    );
    const text = decodeUtf8(raw);
    if (text === undefined) {
      return yield* new InvalidInput({ message: "" });
    }
    if (contentType(ctx) === "application/x-www-form-urlencoded") {
      // Python's `max_num_fields=20` limit.
      if (text.split("&").length > 20) {
        return yield* new InvalidInput({ message: "" });
      }
      return lastValues(parseQs(text, true));
    }
    const value = Option.getOrUndefined(parseJson(text === "" ? "{}" : text));
    if (!isObject(value)) {
      return yield* new InvalidInput({ message: "" });
    }
    return value;
  });
