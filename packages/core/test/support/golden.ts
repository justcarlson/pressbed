/**
 * Frozen reference answers. Each file in `fixtures/golden/` is a gzipped JSON table that maps a
 * SHA-256 of the question to the answer that the retired Python reference gave for it at tag
 * `pre-prune-2026-12`.
 */
import { assert } from "@effect/vitest";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const DIR = join(import.meta.dirname, "..", "fixtures", "golden");

const decodeTable = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const tables = new Map<string, Readonly<Record<string, unknown>>>();

const key = (question: string): string => createHash("sha256").update(question).digest("hex");

const load = (name: string): Readonly<Record<string, unknown>> => {
  const cached = tables.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const table = decodeTable(
    gunzipSync(readFileSync(join(DIR, `${name}.json.gz`))).toString("utf8"),
  );
  tables.set(name, table);
  return table;
};

/** The frozen answer for `question`, as a JSON string. Fails the test when the file holds none. */
export const golden = (name: string, question: string): string => {
  const answer = load(name)[key(question)];
  if (answer === undefined) {
    return assert.fail(
      `No golden answer in fixtures/golden/${name}.json.gz for this input. Did the generator or the seed change?`,
    );
  }
  return JSON.stringify(answer);
};
