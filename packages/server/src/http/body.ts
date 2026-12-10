/**
 * Request body readers. Each one fails the route with `Early` (a ready reply) or `InvalidInput`
 * (the management dispatcher maps it to `400` with the message), like the Python original.
 */
/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor, executor/no-json-parse, executor/no-redundant-primitive-cast -- request-body parse boundary: Python json.loads and strict UTF-8 decode semantics */
import { Effect } from "effect";
import { InvalidInput } from "../store/errors.ts";
import type { Doc } from "../store/util.ts";
import { MAX_CONTROL_BYTES, MAX_REQUEST_BYTES } from "./security.ts";
import { stop } from "./context.ts";
import type { Ctx, Early } from "./context.ts";
import { json } from "./reply.ts";
import { parseQs } from "@pressbed/themes/pyurl";
import { contentType } from "./session.ts";

const fail = (status: number, error: string) => stop(json(status, { ok: false, error }));

const decodeUtf8 = (raw: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return undefined;
  }
};

const isObject = (value: unknown): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `_read_large_json_body`: an upload or check body. `allowEmpty` returns `{}` for a missing or
 * zero Content-Length. Fails with `Early` for every refusal, including bad JSON.
 */
export const readLargeJsonBody = (
  ctx: Ctx,
  options: { readonly allowEmpty?: boolean } = {},
): Effect.Effect<Doc, Early> =>
  Effect.gen(function* () {
    const allowEmpty = options.allowEmpty === true;
    if (ctx.header("Transfer-Encoding")) {
      return yield* fail(400, "Transfer-Encoding is not supported.");
    }
    const lengths = ctx.headerAll("Content-Length");
    if (lengths.length > 1) {
      return yield* fail(400, "Multiple Content-Length headers are not allowed.");
    }
    const header = lengths[0];
    if (header === undefined) {
      if (allowEmpty) {
        return {};
      }
      return yield* fail(411, "Content-Length is required.");
    }
    if (!/^[0-9]+$/.test(header)) {
      return yield* fail(400, "Content-Length must contain only ASCII decimal digits.");
    }
    if (header.length > String(MAX_REQUEST_BYTES).length) {
      return yield* fail(413, "Upload body too large.");
    }
    const length = Number.parseInt(header, 10);
    if (length === 0) {
      if (allowEmpty) {
        return {};
      }
      return yield* fail(400, "Content-Length must be positive.");
    }
    if (length > MAX_REQUEST_BYTES) {
      return yield* fail(413, "Upload body too large.");
    }
    const raw = yield* Effect.catchTag(ctx.readBody(length), "BodyReadError", () =>
      fail(400, "Upload body was incomplete."),
    );
    const text = decodeUtf8(raw);
    let payload: unknown;
    try {
      if (text === undefined) {
        throw new Error("utf-8");
      }
      payload = JSON.parse(text);
    } catch {
      return yield* fail(400, "Request body must be valid UTF-8 JSON.");
    }
    if (!isObject(payload)) {
      return yield* fail(400, "JSON payload must be an object.");
    }
    return payload;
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
      const fields = parseQs(text, true);
      const form: Doc = {};
      for (const [key, values] of Object.entries(fields)) {
        form[key] = values[values.length - 1] as string;
      }
      return form;
    }
    let value: unknown;
    try {
      value = JSON.parse(text === "" ? "{}" : text);
    } catch {
      return yield* new InvalidInput({ message: "" });
    }
    if (!isObject(value)) {
      return yield* new InvalidInput({ message: "" });
    }
    return value;
  });
