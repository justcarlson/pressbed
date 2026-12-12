/**
 * Black-box tests of the file commands of the bundled `pressbed` command: `put`, `get`, `trash`,
 * `restore`, `purge` and `keys create --scope`. The command runs as a real subprocess against a
 * real server. Every check reads the stored bytes back, from the server or from the saved file.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { api, send } from "../../server/test/support/blackbox.ts";
import { Cli, cliLayer, exec, field, isRecord, observe, put, TOKEN } from "./support/cli.ts";
import type { Result, RunOptions } from "./support/cli.ts";

const PART = 8 * 1024 * 1024;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Fixed pseudo-random bytes: binary, with every byte value, and the same on every run. */
const sample = (size: number, seed: number): Buffer => {
  const out = Buffer.alloc(size);
  let state = seed >>> 0 || 1;
  for (let index = 0; index < size; index += 1) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[index] = state & 255;
  }
  return out;
};

const draftOf = (result: Result): Readonly<Record<string, unknown>> => {
  const draft = isRecord(result.json) ? result.json["draft"] : undefined;
  return isRecord(draft) ? draft : {};
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Run the command and return the parsed result. The caller checks the exit code. */
const run = (args: ReadonlyArray<string>, options: RunOptions = {}) =>
  Effect.gen(function* () {
    const side = yield* Cli;
    const [result] = observe(side, yield* exec(side, args, options));
    return result;
  });

describe("cli file commands", () => {
  it.layer(cliLayer, { timeout: 180_000 })("put and get", (it) => {
    it.effect("stores a binary file, dedups it and saves the same bytes", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const data = sample(1_300_000, 11);
        put(side, "clip.webm", data);

        const first = yield* run(
          ["put", "clip.webm", "--json", "--title", "Clip", "--tag", "demo", "--draft"],
          { env: { PRESSBED_AGENT: "ci-agent-77" } },
        );
        assert.strictEqual(first.code, 0, first.stderr);
        assert.strictEqual(isRecord(first.json) ? first.json["ok"] : null, true);
        assert.strictEqual(field(first, "sha256"), sha256(data));
        assert.strictEqual(isRecord(first.json) ? first.json["uploaded"] : null, true);
        const draft = draftOf(first);
        const id = text(draft["draftId"]);
        assert.match(text(draft["publicUrl"]), /\/f\/[a-z0-9-]+$/u);
        assert.strictEqual(draft["visibility"], "private");

        // The server holds the bytes now, so the same file sends nothing.
        const again = yield* run(["put", "clip.webm", "--json", "--draft"]);
        assert.strictEqual(again.code, 0, again.stderr);
        assert.strictEqual(isRecord(again.json) ? again.json["uploaded"] : null, false);

        // The server serves a byte range of what the command stored.
        const slice = yield* send(side.server, `/f/${id}`, {
          headers: { Range: "bytes=1000-1999" },
          accept: "*/*",
        });
        assert.strictEqual(slice.status, 206);
        assert.isTrue(Buffer.from(slice.bytes).equals(data.subarray(1000, 2000)));

        // The command named its sender, and the server kept the name.
        const dump = yield* send(side.server, "/api/admin/snapshot/export");
        assert.include(dump.text, "ci-agent-77");

        const saved = yield* run(["get", text(draft["publicUrl"]), "-o", "saved.webm", "--json"]);
        assert.strictEqual(saved.code, 0, saved.stderr);
        assert.isTrue(readFileSync(join(side.work, "saved.webm")).equals(data));
        assert.strictEqual(field(saved, "sha256"), sha256(data));
        assert.strictEqual(isRecord(saved.json) ? saved.json["verified"] : null, true);

        // A second save to the same name never overwrites.
        const clash = yield* run(["get", id, "-o", "saved.webm"]);
        assert.strictEqual(clash.code, 2);
        assert.isTrue(readFileSync(join(side.work, "saved.webm")).equals(data));

        // A folder gets the file name of the draft.
        mkdirSync(join(side.work, "downloads"));
        const into = yield* run(["get", id, "-o", "downloads"]);
        assert.strictEqual(into.code, 0, into.stderr);
        assert.deepStrictEqual(readdirSync(join(side.work, "downloads")), ["clip.webm"]);
        assert.isTrue(readFileSync(join(side.work, "downloads", "clip.webm")).equals(data));
      }),
    );

    it.effect("sends a file over 8 MiB in resumable parts", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const data = sample(PART + 17, 29);
        put(side, "big.mov", data);
        const sent = yield* run(["put", "big.mov", "--json", "--draft"]);
        assert.strictEqual(sent.code, 0, sent.stderr);
        assert.include(sent.stderr, "Sent part 2 of 2");
        assert.strictEqual(field(sent, "sha256"), sha256(data));
        const id = text(draftOf(sent)["draftId"]);
        const saved = yield* run(["get", id, "-o", "big-copy.mov"]);
        assert.strictEqual(saved.code, 0, saved.stderr);
        assert.isTrue(readFileSync(join(side.work, "big-copy.mov")).equals(data));
        const tail = yield* send(side.server, `/f/${id}`, {
          headers: { Range: `bytes=${PART - 3}-` },
          accept: "*/*",
        });
        assert.strictEqual(tail.status, 206);
        assert.isTrue(Buffer.from(tail.bytes).equals(data.subarray(PART - 3)));
      }),
    );

    it.effect("reads standard input when the file is a dash", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const sent = yield* run(
          ["put", "-", "--json", "--draft", "--title", "note.txt", "--mime", "text/plain"],
          { stdin: "hello from a pipe\n", env: { TMPDIR: process.env["TMPDIR"] ?? "/tmp" } },
        );
        assert.strictEqual(sent.code, 0, sent.stderr);
        const saved = yield* run(["get", text(draftOf(sent)["draftId"]), "-o", "note.txt"]);
        assert.strictEqual(saved.code, 0, saved.stderr);
        assert.strictEqual(
          readFileSync(join(side.work, "note.txt"), "utf8"),
          "hello from a pipe\n",
        );
      }),
    );

    it.effect("refuses bad input before it sends a byte", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const tiny = sample(64, 3);
        put(side, "tiny.png", tiny);
        assert.strictEqual((yield* run(["put", "missing.png"])).code, 2);
        assert.strictEqual(
          (yield* run(["put", "tiny.png", "--draft", "--visibility", "link"])).code,
          2,
        );
        assert.strictEqual((yield* run(["put", "tiny.png", "--visibility", "nobody"])).code, 2);
        assert.strictEqual((yield* run(["put", "tiny.png", "--slug", "A"])).code, 2);
        const check = yield* api(side.server, "/api/blobs/check", {
          json: { blobs: [{ sha256: sha256(tiny), sizeBytes: tiny.length }] },
        });
        assert.deepStrictEqual(check.body["missing"], [sha256(tiny)]);
        assert.strictEqual((yield* run(["get", "../etc"])).code, 2);
        assert.strictEqual((yield* run(["get", "zzzzzzzzzzzz", "-o", "none.bin"])).code, 1);
        assert.deepStrictEqual(
          readdirSync(side.work).filter((name) => name.startsWith(".pressbed-")),
          [],
        );
      }),
    );

    it.effect("accepts a span for the expiry and refuses a past time", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        put(side, "short.png", sample(80, 5));
        const good = yield* run(["put", "short.png", "--json", "--draft", "--expires", "2w"]);
        assert.strictEqual(good.code, 0, good.stderr);
        const past = yield* run(["put", "short.png", "--expires", "2001-01-01T00:00:00Z"]);
        assert.strictEqual(past.code, 1);
        assert.include(past.stderr, "future");
      }),
    );

    it.effect("trashes, restores and purges a file by slug and by /f/ URL", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const data = sample(2048, 41);
        put(side, "gone.png", data);
        const sent = yield* run(["put", "gone.png", "--slug", "gone-cli", "--json", "--draft"]);
        const draft = draftOf(sent);
        const id = text(draft["draftId"]);
        const publicUrl = text(draft["publicUrl"]);
        const served = (): Effect.Effect<number> =>
          Effect.map(send(side.server, `/f/${id}`, { accept: "*/*" }), (res) => res.status);
        assert.strictEqual(yield* served(), 200);

        const trashed = yield* run(["trash", publicUrl]);
        assert.strictEqual(trashed.code, 0, trashed.stderr);
        assert.strictEqual(yield* served(), 404);
        assert.strictEqual((yield* run(["get", id, "-o", "trashed.png"])).code, 1);

        const restored = yield* run(["restore", "gone-cli"]);
        assert.strictEqual(restored.code, 0, restored.stderr);
        assert.strictEqual(yield* served(), 200);

        assert.strictEqual((yield* run(["trash", "gone-cli"])).code, 0);
        const purged = yield* run(["purge", publicUrl]);
        assert.strictEqual(purged.code, 0, purged.stderr);
        assert.strictEqual(yield* served(), 404);
        assert.strictEqual((yield* run(["restore", "gone-cli"])).code, 1);
      }),
    );

    it.effect("makes keys with a scope that the server enforces", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        put(side, "scoped.png", sample(96, 7));
        const read = yield* run(["keys", "create", "reader", "--scope", "ro", "--json"]);
        assert.strictEqual(read.code, 0, read.stderr);
        const readKey = field(read, "token");
        const made = isRecord(read.json) ? read.json["apiKey"] : undefined;
        assert.strictEqual(isRecord(made) ? made["scope"] : null, "ro");
        assert.isAbove(readKey.length, 8);
        const fallback = yield* run(["keys", "create", "writer", "--json"]);
        const writeKey = field(fallback, "token");
        const fallbackMade = isRecord(fallback.json) ? fallback.json["apiKey"] : undefined;
        assert.strictEqual(isRecord(fallbackMade) ? fallbackMade["scope"] : null, "rw");
        assert.isAbove(writeKey.length, 8);
        assert.notStrictEqual(readKey, writeKey);
        assert.strictEqual((yield* run(["keys", "create", "x", "--scope", "root"])).code, 2);

        const denied = yield* run(["put", "scoped.png", "--draft"], {
          env: { PRESSBED_API_KEY: readKey },
        });
        assert.strictEqual(denied.code, 1);
        const allowed = yield* run(["put", "scoped.png", "--draft", "--json"], {
          env: { PRESSBED_API_KEY: writeKey },
        });
        assert.strictEqual(allowed.code, 0, allowed.stderr);

        // The read-only key still reads, and an unknown key is refused.
        const listed = yield* run(["list", "--json"], { env: { PRESSBED_API_KEY: readKey } });
        assert.strictEqual(listed.code, 0, listed.stderr);
        const wrong = yield* run(["put", "scoped.png", "--draft"], {
          env: { PRESSBED_API_KEY: TOKEN.slice(0, 10) },
        });
        assert.strictEqual(wrong.code, 1);
      }),
    );
  });
});
