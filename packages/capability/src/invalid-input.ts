import { Schema } from "effect";

/** The raw input could not be decoded into the contract input. */
export class InvalidInput extends Schema.TaggedError<
  InvalidInput,
  { readonly brand: unique symbol }
>()("InvalidInput", {
  message: Schema.String,
}) {}
