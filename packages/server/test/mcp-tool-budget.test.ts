/** Exercise the old and new spellings on the wire, including dependent calls and conflicts. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { api, Server, serverLayer } from "./support/blackbox.ts";

const MAX_TOOLS = 40;
const parseText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const Tool = Schema.Struct({
  name: Schema.String,
  title: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  inputSchema: Schema.Struct({ type: Schema.Literal("object") }),
  outputSchema: Schema.Struct({
    type: Schema.Literal("object"),
    required: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  annotations: Schema.Struct({
    title: Schema.String,
    readOnlyHint: Schema.Boolean,
    destructiveHint: Schema.Boolean,
    idempotentHint: Schema.Boolean,
    openWorldHint: Schema.Boolean,
  }),
});
const readTools = Schema.decodeUnknownSync(Schema.Array(Tool));

describe("/mcp tool budget", () => {
  it.layer(serverLayer())("over HTTP", (it) => {
    for (const spelling of ["canonical", "v0.14.0"]) {
      it.effect(`dispatches all 36 ${spelling} calls with the advertised result fields`, () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rpc = (method: string, params?: unknown) =>
            api(server, "/mcp", { json: { jsonrpc: "2.0", id: 1, method, params } });
          const listed = yield* rpc("tools/list");
          assert.strictEqual(listed.status, 200);
          const tools = readTools(listed.body["result"].tools);
          assert.strictEqual(tools.length, MAX_TOOLS);
          const names = new Map(tools.map((t) => [t.name, t]));
          assert.strictEqual(names.size, tools.length);
          for (const tool of tools) assert.strictEqual(tool.title, tool.annotations.title);
          const called = new Set(["list_prompts", "get_prompt", "upsert_prompt", "patch_prompt"]);
          const invoke = (canonical: string, legacy: string, args: unknown = {}) =>
            Effect.gen(function* () {
              called.add(canonical);
              assert.isFalse(names.has(legacy), legacy);
              const name = spelling === "canonical" ? canonical : legacy;
              const reply = yield* rpc("tools/call", { name, arguments: args });
              assert.strictEqual(reply.status, 200, name);
              const result = reply.body["result"];
              assert.isFalse(result?.isError, `${name} ${JSON.stringify(reply.body)}`);
              assert.deepStrictEqual(parseText(result.content[0].text), result.structuredContent);
              for (const key of names.get(canonical)?.outputSchema.required ?? [])
                assert.property(result.structuredContent, key, name);
              return result.structuredContent;
            });
          const draft = yield* invoke("upsert_draft", "pressbed_put_doc", {
            content: "Storm watch",
          });
          const target = { ref: draft.draftId };
          yield* invoke("list_drafts", "pressbed_list");
          yield* invoke("search_drafts", "pressbed_search", { query: "Storm" });
          yield* invoke("get_draft", "pressbed_get", target);
          yield* invoke("read_text", "pressbed_read_text", target);
          yield* invoke("tag_draft", "pressbed_tag", { ...target, tags: ["weather"] });
          yield* invoke("move_draft_to_trash", "pressbed_trash", target);
          yield* invoke("restore_draft", "pressbed_restore", target);
          const file = yield* invoke("upload_file", "pressbed_put_file", {
            filename: "notes.txt",
            text: "Forecast",
          });
          yield* invoke("refresh_draft_index", "pressbed_reindex", { ref: file.draft.draftId });
          yield* invoke("publish_ui", "pressbed_publish_ui", {
            html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="pressbed-ui" content="1 pack=grid archetype=decision"><title>Weather</title></head><body><main><h1>Weather</h1></main></body></html>',
          });
          const { artifact } = yield* invoke("create_artifact", "artifact_create", {
            title: "Field notes",
          });
          const ref = artifact.id;
          yield* invoke("list_artifacts", "artifact_list");
          yield* invoke("get_artifact", "artifact_get", { ref });
          yield* invoke("update_artifact", "artifact_update", { ref, title: "Observations" });
          yield* invoke("commit_version", "artifact_commit", {
            ref,
            files: { "index.html": "Cloudy" },
          });
          yield* invoke("read_file", "artifact_read_file", { ref, path: "index.html" });
          yield* invoke("list_versions", "artifact_versions", { ref });
          const doc = { ref, path: "notes" };
          yield* invoke("upsert_document", "artifact_doc_put", { ...doc, data: { sky: "gray" } });
          yield* invoke("patch_document", "artifact_doc_patch", { ...doc, data: { temp: 37 } });
          yield* invoke("get_document", "artifact_doc_get", doc);
          yield* invoke("list_documents", "artifact_doc_list", { ref });
          yield* invoke("create_checkpoint", "artifact_checkpoint", { ref });
          yield* invoke("delete_document", "artifact_doc_delete", doc);
          const { comment } = yield* invoke("create_comment", "comment_create", {
            ref,
            text: "Rain?",
          });
          const thread = { ref, id: comment.id };
          yield* invoke("reply_comment", "comment_reply", { ...thread, text: "Yes" });
          yield* invoke("list_comments", "comment_list", { ref });
          yield* invoke("send_comment_to_agent", "comment_send_agent", thread);
          yield* invoke("set_comment_resolved", "comment_resolve", thread);
          yield* invoke("delete_comment", "comment_delete", thread);
          const { chat } = yield* invoke("create_chat", "chat_create", {
            ref,
            title: "Forecast",
            host: "box",
            text: "Report",
          });
          const session = { ref, sid: chat.sid };
          yield* invoke("get_chat", "chat_get", session);
          yield* invoke("list_chats", "chat_list", { ref });
          yield* invoke("reply_chat", "chat_reply", { ...session, text: "More" });
          const retry = yield* rpc("tools/call", {
            name: spelling === "canonical" ? "restart_chat_turn" : "chat_retry",
            arguments: session,
          });
          assert.isTrue(retry.body["result"]?.isError);
          assert.strictEqual(retry.body["result"].content[0].text, "conflict");
          called.add("restart_chat_turn");
          yield* invoke("delete_artifact", "artifact_delete", { ref });
          assert.sameMembers([...names.keys()], [...called]);
        }),
      );
    }
  });
});
