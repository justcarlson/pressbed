/**
 * The file boundary of the suite: read and write text, load the rubric. Every read decodes through
 * a schema from `schema.ts`, so a bad file fails with a `FileError` that names the file.
 */
import { Effect, Predicate, Schema } from "effect";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CanonicalViewportsJson, decodeRubric, RubricFileJson } from "./schema.ts";
import type { CanonicalViewportsType, RubricType } from "./schema.ts";

export class FileError extends Schema.TaggedError<FileError>()("FileError", {
  message: Schema.String,
}) {}

/* oxlint-disable executor/no-unknown-error-message -- node fs and playwright boundary: a thrown value has no type */
/** The text of a thrown value, for an error message. */
export const describe = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

export const readText = (path: string): Effect.Effect<string, FileError> =>
  Effect.try({
    try: () => readFileSync(path, "utf8"),
    catch: (cause) => new FileError({ message: `Cannot read ${path}: ${describe(cause)}` }),
  });

export const writeText = (path: string, text: string): Effect.Effect<void, FileError> =>
  Effect.try({
    try: () => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    catch: (cause) => new FileError({ message: `Cannot write ${path}: ${describe(cause)}` }),
  });

/** Decode a JSON file through a `Schema.fromJsonString` schema. */
export const readJson = <A>(
  schema: Schema.Codec<A, string>,
  path: string,
): Effect.Effect<A, FileError> =>
  readText(path).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(schema)(text).pipe(
        Effect.mapError(
          (cause) => new FileError({ message: `Invalid ${path}: ${describe(cause)}` }),
        ),
      ),
    ),
  );

/** The repository root: this file is `packages/evals-ui/src/files.ts`. */
export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
export const RUBRIC_PATH = join(REPO_ROOT, "evals", "ui", "rubric.json");
export const VIEWPORTS_PATH = join(REPO_ROOT, "evals", "ui", "viewports.json");

export const loadViewports = (
  path: string = VIEWPORTS_PATH,
): Effect.Effect<CanonicalViewportsType, FileError> => readJson(CanonicalViewportsJson, path);

const decodeViewportsSync = Schema.decodeUnknownSync(CanonicalViewportsJson);

export const loadViewportsSync = (path: string = VIEWPORTS_PATH): CanonicalViewportsType =>
  decodeViewportsSync(readFileSync(path, "utf8"));

const decodeRubricAt = (input: unknown, path: string): Effect.Effect<RubricType, FileError> =>
  decodeRubric(input).pipe(
    Effect.mapError((cause) => new FileError({ message: `Invalid ${path}: ${describe(cause)}` })),
  );

export const loadRubric = (path: string = RUBRIC_PATH): Effect.Effect<RubricType, FileError> =>
  Effect.gen(function* () {
    const file = yield* readJson(RubricFileJson, path);
    if (file.viewports !== undefined) {
      return yield* decodeRubricAt(file, path);
    }
    if (file.viewportsRef === undefined) {
      return yield* new FileError({
        message: `Invalid ${path}: missing viewports or viewportsRef`,
      });
    }
    const { viewportsRef: _viewportsRef, ...rest } = file;
    const viewports = yield* loadViewports(resolve(dirname(path), file.viewportsRef));
    return yield* decodeRubricAt({ ...rest, viewports }, path);
  });
