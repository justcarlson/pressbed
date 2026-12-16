import { Schema } from "effect";

/** The artifact, version, file or document does not exist for this caller. Maps to HTTP 404. */
export class ArtifactNotFound extends Schema.TaggedError<
  ArtifactNotFound,
  { readonly brand: unique symbol }
>()("ArtifactNotFound", { message: Schema.String }) {}

/** The caller's role is too low for this action or path. Maps to HTTP 403. */
export class ArtifactForbidden extends Schema.TaggedError<
  ArtifactForbidden,
  { readonly brand: unique symbol }
>()("ArtifactForbidden", { message: Schema.String }) {}

/**
 * An optimistic lock failed. `head` and `base` carry a file commit's versions; `rev` carries a
 * document's current revision. Maps to HTTP 409.
 */
export class ArtifactConflict extends Schema.TaggedError<
  ArtifactConflict,
  { readonly brand: unique symbol }
>()("ArtifactConflict", {
  message: Schema.String,
  head: Schema.optionalKey(Schema.Int),
  base: Schema.optionalKey(Schema.Int),
  rev: Schema.optionalKey(Schema.Int),
}) {}

/** A size or count cap stopped the write. Maps to HTTP 422. */
export class ArtifactLimit extends Schema.TaggedError<
  ArtifactLimit,
  { readonly brand: unique symbol }
>()("ArtifactLimit", { message: Schema.String }) {}

/** The host's storage failed. Maps to HTTP 500. */
export class ArtifactFault extends Schema.TaggedError<
  ArtifactFault,
  { readonly brand: unique symbol }
>()("ArtifactFault", { message: Schema.String }) {}
