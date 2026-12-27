/**
 * Black-box smoke test of `pressbed artifact`: the bundled command runs as a real subprocess
 * against a real server, and every check reads the result back through the same command.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { cliLayer, Cli, exec, isRecord, observe } from "./support/cli.ts";
import type { Result } from "./support/cli.ts";

const run = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const side = yield* Cli;
    const [result] = observe(side, yield* exec(side, args));
    return result;
  });

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};
const data = (result: Result): Readonly<Record<string, unknown>> =>
  record(record(result.json)["data"]);

describe("cli artifact", { timeout: 30_000 }, () => {
  it.layer(cliLayer, { timeout: 180_000 })("artifact", (it) => {
    it.effect(
      "creates, writes a doc and reads it back",
      () =>
        Effect.gen(function* () {
          const created = yield* run(["artifact", "create", "--title", "Notes", "--json"]);
          assert.strictEqual(created.code, 0, created.stderr);
          assert.strictEqual(record(created.json)["ok"], true);
          const draftId = record(data(created)["artifact"])["id"];
          assert.strictEqual(typeof draftId, "string", created.stdout);
          const ref = String(draftId);

          const put = yield* run([
            "artifact",
            "doc-put",
            ref,
            "todo/one",
            "--data",
            '{"done":false}',
            "--json",
          ]);
          assert.strictEqual(put.code, 0, put.stderr + put.stdout);

          const got = yield* run(["artifact", "doc-get", ref, "todo/one", "--json"]);
          assert.strictEqual(got.code, 0, got.stderr + got.stdout);
          assert.strictEqual(record(record(data(got)["doc"])["data"])["done"], false, got.stdout);
        }),
      30_000,
    );

    it.effect(
      "writes comment threads and agent chats and reads them back",
      () =>
        Effect.gen(function* () {
          const created = yield* run(["artifact", "create", "--title", "Talk", "--json"]);
          assert.strictEqual(created.code, 0, created.stderr);
          const ref = String(record(data(created)["artifact"])["id"]);

          const started = yield* run([
            "artifact",
            "comment",
            "create",
            ref,
            "--text",
            "first",
            "--json",
          ]);
          assert.strictEqual(started.code, 0, started.stderr + started.stdout);
          const comment = record(data(started)["comment"]);
          assert.strictEqual(comment["verified"], true, started.stdout);
          const id = String(comment["id"]);

          const replied = yield* run([
            "artifact",
            "comment",
            "reply",
            ref,
            id,
            "--text",
            "second",
            "--json",
          ]);
          assert.strictEqual(replied.code, 0, replied.stderr + replied.stdout);
          const resolved = yield* run(["artifact", "comment", "resolve", ref, id, "--json"]);
          assert.strictEqual(resolved.code, 0, resolved.stderr + resolved.stdout);
          const listed = yield* run(["artifact", "comment", "list", ref, "--json"]);
          assert.strictEqual(listed.code, 0, listed.stderr + listed.stdout);
          const threads = data(listed)["comments"];
          assert.isTrue(Array.isArray(threads) && threads.length === 1, listed.stdout);
          const thread = record(Array.isArray(threads) ? threads[0] : undefined);
          assert.strictEqual(thread["resolved"], true);
          assert.strictEqual(Array.isArray(thread["msgs"]) ? thread["msgs"].length : 0, 2);

          const chat = yield* run([
            "artifact",
            "chat",
            "create",
            ref,
            "--host",
            "box",
            "--title",
            "Plan",
            "--text",
            "hello",
            "--json",
          ]);
          assert.strictEqual(chat.code, 0, chat.stderr + chat.stdout);
          const sid = String(record(data(chat)["chat"])["sid"]);
          assert.strictEqual(record(data(chat)["chat"])["agent"], "requested");
          const got = yield* run(["artifact", "chat", "get", ref, sid, "--json"]);
          assert.strictEqual(got.code, 0, got.stderr + got.stdout);
          assert.strictEqual(record(data(got)["chat"])["title"], "Plan");
          const reply = yield* run([
            "artifact",
            "chat",
            "reply",
            ref,
            sid,
            "--text",
            "more",
            "--json",
          ]);
          assert.strictEqual(reply.code, 0, reply.stderr + reply.stdout);
          const all = yield* run(["artifact", "chat", "list", ref, "--json"]);
          assert.strictEqual(all.code, 0, all.stderr + all.stdout);
          const rows = data(all)["chats"];
          assert.isTrue(Array.isArray(rows) && rows.length === 1, all.stdout);
        }),
      30_000,
    );

    it.effect(
      "reports a missing artifact with exit code 1",
      () =>
        Effect.gen(function* () {
          const res = yield* run(["artifact", "get", "no-such-artifact"]);
          assert.strictEqual(res.code, 1, res.stdout);
        }),
      30_000,
    );
  });
});
