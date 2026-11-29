/**
 * Typed Store errors. Each one maps to a Python exception in `tailplan_server.py`, so the HTTP layer
 * (Wave 3B) can choose the same status codes:
 *
 * - `StorageError`: the metadata database or a draft file is unusable (`StorageError`).
 * - `IdempotencyConflict`: a request key was reused with another payload.
 * - `ConflictError`: a name clash, with an optional machine code (`ConflictError`).
 * - `NotFoundError`: a draft, account or code is missing (`KeyError`).
 * - `InvalidInput`: a value failed its rule (`ValueError`).
 * - `PermissionDenied`: the caller may not do it (`PermissionError`, `AccessDenied`).
 * - `PolicyLimit`: a count or size limit (`PolicyLimit`).
 * - `PolicyLoadError`: `rbac-policy.json` is unreadable or invalid.
 */
import { Schema } from "effect";

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  message: Schema.String,
}) {}

export class IdempotencyConflict extends Schema.TaggedError<IdempotencyConflict>()(
  "IdempotencyConflict",
  { message: Schema.String },
) {}

export class ConflictError extends Schema.TaggedError<ConflictError>()("ConflictError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("NotFoundError", {
  message: Schema.String,
}) {}

export class InvalidInput extends Schema.TaggedError<InvalidInput>()("InvalidInput", {
  message: Schema.String,
}) {}

export class PermissionDenied extends Schema.TaggedError<PermissionDenied>()("PermissionDenied", {
  message: Schema.String,
}) {}

export class PolicyLimit extends Schema.TaggedError<PolicyLimit>()("PolicyLimit", {
  message: Schema.String,
}) {}

export class PolicyLoadError extends Schema.TaggedError<PolicyLoadError>()("PolicyLoadError", {
  message: Schema.String,
}) {}

/** Every error a Store call can fail with. */
export type StoreError =
  | StorageError
  | IdempotencyConflict
  | ConflictError
  | NotFoundError
  | InvalidInput
  | PermissionDenied
  | PolicyLimit;
