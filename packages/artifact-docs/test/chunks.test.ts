import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";

import { utf8Size } from "../src/access.ts";
import { chunkDocs } from "../src/versions.ts";

const Chunk = Schema.fromJsonString(
  Schema.Struct({ docs: Schema.Array(Schema.Struct({ path: Schema.String })) }),
);
const decodeChunk = Schema.decodeUnknownSync(Chunk);

const doc = (path: string, size: number) => ({ path, rev: 1, body: "é".repeat(size) });

describe("checkpoint chunks", () => {
  it("keeps every chunk, wrapper and commas included, within the limit", () => {
    const limit = 400;
    const rows = Array.from({ length: 40 }, (_, index) => doc(`d/${index}`, 10 + (index % 7) * 9));
    const chunks = chunkDocs(rows, limit);
    assert.isAbove(chunks.length, 1);
    for (const chunk of chunks) {
      assert.isAtMost(utf8Size(chunk), limit);
    }
    const back = chunks.flatMap((chunk) => decodeChunk(chunk).docs);
    assert.deepEqual(
      back.map((row) => row.path),
      rows.map((row) => row.path),
    );
  });

  it("splits where the next row would pass the limit by exactly the comma", () => {
    const first = doc("a", 20);
    const second = doc("b", 20);
    const whole = utf8Size(JSON.stringify({ v: 1, docs: [first, second] }));
    assert.strictEqual(chunkDocs([first, second], whole).length, 1);
    assert.strictEqual(chunkDocs([first, second], whole - 1).length, 2);
  });

  it("emits one chunk for no documents", () => {
    assert.deepEqual(chunkDocs([]), ['{"v":1,"docs":[]}']);
  });
});
