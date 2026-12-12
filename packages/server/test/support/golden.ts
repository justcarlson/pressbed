/**
 * Frozen reference answers from the retired Python server at tag `pre-prune-2026-12`. The file
 * `fixtures/golden.json.gz` maps a SHA-256 of `<mode>\n<json args>` to the answer.
 */
import { assert } from "@effect/vitest";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const FILE = join(import.meta.dirname, "..", "fixtures", "golden.json.gz");

const Answer = Schema.Record(Schema.String, Schema.Unknown);
const decodeTable = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Answer)),
);

let table: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;

const goldenKey = (mode: string, args: unknown): string =>
  createHash("sha256")
    .update(`${mode}\n${JSON.stringify(args)}`)
    .digest("hex");

/** The frozen answer for `mode` and `args`. Fails the test when the file holds none. */
export const golden = (mode: string, args: unknown = {}): Readonly<Record<string, unknown>> => {
  table ??= decodeTable(gunzipSync(readFileSync(FILE)).toString("utf8"));
  const answer = table[goldenKey(mode, args)];
  if (answer === undefined) {
    return assert.fail(
      `No golden answer for "${mode}" in fixtures/golden.json.gz. Did the inputs change?`,
    );
  }
  return answer;
};
