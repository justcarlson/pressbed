/* oxlint-disable typescript/no-explicit-any -- the tests read many JSON shapes */
/**
 * Suite 1 of the W12B end-to-end tests: the artifact API, the `pressbed` command, the static
 * export, the MCP tools and the node contract, all against one real server and the real bundled
 * command. Every account is `@example.test`, every address is loopback, and the node tests always
 * pass `--host box-1`, so no real host name is read or printed.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readZip } from "@pressbed/export-static/zip";
import {
  createArtifactViaApi,
  e2eApi,
  e2eSend,
  grantRole,
  launchBrowser,
  openSignedInContext,
  readDocViaApi,
  runPressbedCli,
  World,
  worldLayer,
  writeDocViaApi,
} from "./support/harness.ts";
import type { CliOptions, E2eWorld } from "./support/harness.ts";

/** One value per run, so the names of a test never meet the names of another. */
const RUN = Date.now().toString(36);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** A `pressbed artifact ...` call that must work: the envelope is ok and its data comes back. */
const cliData = (world: E2eWorld, args: ReadonlyArray<string>, options?: CliOptions) =>
  Effect.gen(function* () {
    const result = yield* runPressbedCli(world, [...args, "--json"], options);
    assert.strictEqual(result.code, 0, `${args.join(" ")}: ${result.stderr}${result.stdout}`);
    assert.strictEqual(result.json?.ok, true, result.stdout);
    return result.json.data as any;
  });

/** A `pressbed` call that must fail with `code`. */
const cliFails = (
  world: E2eWorld,
  args: ReadonlyArray<string>,
  code: number,
  options?: CliOptions,
) =>
  Effect.gen(function* () {
    const result = yield* runPressbedCli(world, args, options);
    assert.strictEqual(result.code, code, `${args.join(" ")}: ${result.stderr}${result.stdout}`);
    return result;
  });

/** Commit files over the API. The head is read first, because every later commit needs it. */
const commit = (
  world: E2eWorld,
  ref: string,
  body: Readonly<Record<string, unknown>>,
  who: Parameters<typeof e2eApi>[1] = "owner",
) =>
  Effect.gen(function* () {
    const versions = yield* e2eApi(world, who, `/api/a/${ref}/v`);
    const head = versions.body["head"];
    return yield* e2eApi(world, who, `/api/a/${ref}/v`, {
      json: typeof head === "number" && head > 0 ? { base: head, ...body } : body,
    });
  });

const mustCommit = (world: E2eWorld, ref: string, body: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const done = yield* commit(world, ref, body);
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    return done.body["version"] as any;
  });

/** The files of an archive by path. */
const unzip = (bytes: Uint8Array): Record<string, string> => {
  const read = readZip(bytes);
  assert.isTrue(Result.isSuccess(read), "the archive is a ZIP");
  return Result.isSuccess(read)
    ? Object.fromEntries(read.success.map((file) => [file.path, decode(file.bytes)]))
    : {};
};

const archive = (world: E2eWorld, ref: string, query = "") =>
  e2eSend(world, "owner", `/f/${ref}/archive${query}`, { accept: "*/*" });

const mcp = (world: E2eWorld, token: string | null | undefined, method: string, params?: unknown) =>
  e2eApi(world, token === null ? "anon" : token === undefined ? "owner" : { key: token }, "/mcp", {
    json: { jsonrpc: "2.0", id: 1, method, params },
  });

const tool = (
  world: E2eWorld,
  token: string | null | undefined,
  name: string,
  args: unknown = {},
) => mcp(world, token, "tools/call", { name, arguments: args });

/** The structured result of a tool call that worked. */
const toolOk = (reply: { readonly status: number; readonly body: Record<string, any> }): any => {
  assert.strictEqual(reply.status, 200, JSON.stringify(reply.body));
  assert.isFalse(reply.body["result"]?.isError, JSON.stringify(reply.body));
  return reply.body["result"].structuredContent;
};

describe("e2e suite 1: artifact API and command", () => {
  it.layer(worldLayer, { timeout: 180_000 })("one world", (it) => {
    it.effect(
      "E01 creates an artifact over the API and the command, and lists both",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const title = `E01 alpha ${RUN}`;
          const made = yield* e2eApi(world, "owner", "/api/a", {
            json: { title, folder: `e01-${RUN}` },
          });
          assert.strictEqual(made.status, 200, JSON.stringify(made.body));
          const id = String(made.body["artifact"].id);
          assert.strictEqual(made.body["artifact"].title, title);

          const viaCli = yield* cliData(world, [
            "artifact",
            "create",
            "--title",
            `E01 beta ${RUN}`,
          ]);
          const cliId = String(viaCli.artifact.id);
          assert.notStrictEqual(cliId, id);

          const listed = yield* e2eApi(world, "owner", "/api/a");
          assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
          const ids = (listed.body["artifacts"] as ReadonlyArray<any>).map((row) => String(row.id));
          assert.includeMembers(ids, [id, cliId]);

          const byCli = yield* cliData(world, ["artifact", "list"]);
          assert.includeMembers(
            (byCli.artifacts as ReadonlyArray<any>).map((row) => String(row.id)),
            [id, cliId],
          );

          const one = yield* e2eApi(world, "owner", `/api/a/${id}`);
          assert.strictEqual(one.status, 200);
          assert.strictEqual(one.body["artifact"].id, id);
          // Nobody and an unknown id are refused.
          assert.strictEqual((yield* e2eApi(world, "anon", "/api/a")).status, 401);
          assert.strictEqual(
            (yield* e2eApi(world, "owner", "/api/a/no-such-artifact")).status,
            404,
          );
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E02 pushes and pulls files over the API and the command",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E02 files ${RUN}` });
          const first = yield* mustCommit(world, id, {
            files: {
              "index.html": "<!doctype html><title>E02</title><h1>push</h1>",
              "css/site.css": "h1{color:#123456}",
              "bin/raw.dat": { base64: "AAEC/w==" },
            },
            msg: "api push",
          });
          assert.strictEqual(first.n, 1);
          assert.deepEqual(Object.keys(first.files).sort(), [
            "bin/raw.dat",
            "css/site.css",
            "index.html",
          ]);
          assert.strictEqual(first.files["bin/raw.dat"].size, 4);

          // Pull as JSON and as raw bytes.
          const envelope = yield* e2eApi(world, "owner", `/api/a/${id}/f/index.html`);
          assert.strictEqual(envelope.status, 200);
          assert.strictEqual(envelope.body["encoding"], "utf8");
          assert.include(envelope.body["content"], "<h1>push</h1>");
          const raw = yield* e2eSend(world, "owner", `/api/a/${id}/f/bin/raw.dat`, {
            accept: "*/*",
          });
          assert.strictEqual(raw.status, 200);
          assert.deepEqual([...raw.bytes], [0, 1, 2, 255]);

          // Push through the command: a new file arrives and the old files stay.
          const pushed = yield* cliData(world, [
            "artifact",
            "commit",
            id,
            "--base",
            "1",
            "--msg",
            "cli push",
            "--files",
            JSON.stringify({ "notes/cli.txt": "written by the command" }),
          ]);
          assert.strictEqual(pushed.version.n, 2);
          assert.include(Object.keys(pushed.version.files), "index.html");
          assert.include(Object.keys(pushed.version.files), "notes/cli.txt");

          // Pull through the command and read the same bytes over the API.
          const pulled = yield* cliData(world, ["artifact", "read-file", id, "notes/cli.txt"]);
          assert.strictEqual(pulled.content, "written by the command");
          const back = yield* e2eSend(world, "owner", `/api/a/${id}/f/notes/cli.txt`, {
            accept: "*/*",
          });
          assert.strictEqual(back.text, "written by the command");

          // A stale base is a conflict, and `rm` deletes.
          const stale = yield* e2eApi(world, "owner", `/api/a/${id}/v`, {
            json: { base: 1, files: { "late.txt": "x" } },
          });
          assert.strictEqual(stale.status, 409, JSON.stringify(stale.body));
          assert.strictEqual(stale.body["head"], 2);
          const removed = yield* mustCommit(world, id, { rm: ["css/site.css"] });
          assert.notProperty(removed.files, "css/site.css");
          const gone = yield* e2eApi(world, "owner", `/api/a/${id}/f/css/site.css`);
          assert.strictEqual(gone.status, 404);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E03 keeps the version history and restores an old version",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E03 history ${RUN}` });
          yield* mustCommit(world, id, { files: { "a.txt": "one" }, msg: "first" });
          yield* mustCommit(world, id, {
            files: { "a.txt": "two", "b.txt": "extra" },
            msg: "second",
          });
          yield* mustCommit(world, id, { files: { "a.txt": "three" }, msg: "third" });

          const history = yield* e2eApi(world, "owner", `/api/a/${id}/v`);
          assert.strictEqual(history.status, 200);
          assert.strictEqual(history.body["head"], 3);
          const versions = history.body["versions"] as ReadonlyArray<any>;
          assert.deepEqual(
            versions.map((version) => version.n),
            [1, 2, 3],
          );
          assert.deepEqual(
            versions.map((version) => version.msg),
            ["first", "second", "third"],
          );

          const old = yield* e2eApi(world, "owner", `/api/a/${id}/f/a.txt?version=1`);
          assert.strictEqual(old.body["content"], "one");
          const now = yield* e2eApi(world, "owner", `/api/a/${id}/f/a.txt`);
          assert.strictEqual(now.body["content"], "three");

          // Restore version 1 over the API: a new version, never a rewrite.
          const restored = yield* mustCommit(world, id, { from: 1 });
          assert.strictEqual(restored.n, 4);
          assert.deepEqual(Object.keys(restored.files), ["a.txt"]);
          const after = yield* e2eApi(world, "owner", `/api/a/${id}/f/a.txt`);
          assert.strictEqual(after.body["content"], "one");
          const kept = yield* e2eApi(world, "owner", `/api/a/${id}/f/a.txt?version=3`);
          assert.strictEqual(kept.body["content"], "three");

          // The command lists the same history and restores version 2.
          const listed = yield* cliData(world, ["artifact", "versions", id]);
          assert.deepEqual(
            (listed.versions as ReadonlyArray<any>).map((version) => version.n),
            [1, 2, 3, 4],
          );
          const again = yield* cliData(world, [
            "artifact",
            "commit",
            id,
            "--from",
            "2",
            "--base",
            "4",
          ]);
          assert.strictEqual(again.version.n, 5);
          const second = yield* cliData(world, ["artifact", "read-file", id, "b.txt"]);
          assert.strictEqual(second.content, "extra");

          // A restore of a version that is not there is a refusal, not a new version.
          const missing = yield* e2eApi(world, "owner", `/api/a/${id}/v`, {
            json: { from: 99, base: 5 },
          });
          assert.isAtLeast(missing.status, 400);
          assert.strictEqual((yield* e2eApi(world, "owner", `/api/a/${id}/v`)).body["head"], 5);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E04 renames, moves, archives and deletes an artifact",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const folder = `e04-a-${RUN}`;
          const moved = `e04-b-${RUN}`;
          const id = yield* createArtifactViaApi(world, { title: `E04 before ${RUN}`, folder });

          const renamed = yield* e2eApi(world, "owner", `/api/a/${id}`, {
            method: "PATCH",
            json: { title: `E04 after ${RUN}` },
          });
          assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
          assert.strictEqual(renamed.body["artifact"].title, `E04 after ${RUN}`);

          const inFirst = yield* e2eApi(world, "owner", `/api/a?folder=${folder}`);
          assert.deepEqual(
            (inFirst.body["artifacts"] as ReadonlyArray<any>).map((row) => row.id),
            [id],
          );
          const move = yield* e2eApi(world, "owner", `/api/a/${id}`, {
            method: "PATCH",
            json: { folder: moved },
          });
          assert.strictEqual(move.status, 200, JSON.stringify(move.body));
          assert.deepEqual(
            (yield* e2eApi(world, "owner", `/api/a?folder=${folder}`)).body["artifacts"],
            [],
          );
          assert.deepEqual(
            (
              (yield* e2eApi(world, "owner", `/api/a?folder=${moved}`)).body[
                "artifacts"
              ] as ReadonlyArray<any>
            ).map((row) => row.id),
            [id],
          );

          // The command renames too.
          const byCli = yield* cliData(world, [
            "artifact",
            "update",
            id,
            "--title",
            `E04 cli ${RUN}`,
          ]);
          assert.strictEqual(byCli.artifact.title, `E04 cli ${RUN}`);

          // An editor may write but may not delete. A viewer may not rename.
          yield* grantRole(world, id, "editor", "editor");
          yield* grantRole(world, id, "viewer", "viewer");
          const editorRename = yield* e2eApi(world, "editor", `/api/a/${id}`, {
            method: "PATCH",
            json: { title: `E04 editor ${RUN}` },
          });
          assert.strictEqual(editorRename.status, 200, JSON.stringify(editorRename.body));
          const viewerRename = yield* e2eApi(world, "viewer", `/api/a/${id}`, {
            method: "PATCH",
            json: { title: "no" },
          });
          assert.strictEqual(viewerRename.status, 403);
          const editorDelete = yield* e2eApi(world, "editor", `/api/a/${id}`, { method: "DELETE" });
          assert.strictEqual(editorDelete.status, 403, JSON.stringify(editorDelete.body));
          assert.strictEqual((yield* e2eApi(world, "owner", `/api/a/${id}`)).status, 200);

          // Archive keeps the artifact and marks it.
          const archived = yield* e2eApi(world, "owner", `/api/drafts/${id}`, {
            method: "PATCH",
            json: { archived: true },
          });
          assert.strictEqual(archived.status, 200, JSON.stringify(archived.body));
          assert.strictEqual(archived.body["draft"]?.archived ?? archived.body["archived"], true);
          const hidden = yield* e2eApi(world, "owner", "/api/drafts?limit=500");
          assert.notInclude(
            (hidden.body["drafts"] as ReadonlyArray<any>).map((row) => row.draftId),
            id,
          );
          const shown = yield* e2eApi(world, "owner", "/api/drafts?archived=1&limit=500");
          assert.include(
            (shown.body["drafts"] as ReadonlyArray<any>).map((row) => row.draftId),
            id,
          );

          // Delete removes it for good.
          const deleted = yield* e2eApi(world, "owner", `/api/a/${id}`, { method: "DELETE" });
          assert.strictEqual(deleted.status, 200, JSON.stringify(deleted.body));
          assert.strictEqual(deleted.body["deleted"], true);
          assert.strictEqual((yield* e2eApi(world, "owner", `/api/a/${id}`)).status, 404);
          assert.notInclude(
            ((yield* e2eApi(world, "owner", "/api/a")).body["artifacts"] as ReadonlyArray<any>).map(
              (row) => row.id,
            ),
            id,
          );

          const viaCli = yield* createArtifactViaApi(world, { title: `E04 cli delete ${RUN}` });
          const gone = yield* cliData(world, ["artifact", "delete", viaCli]);
          assert.strictEqual(gone.deleted, true);
          yield* cliFails(world, ["artifact", "get", viaCli, "--json"], 1);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E05 creates, reads, merges and deletes documents with revision checks",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E05 docs ${RUN}` });

          const created = yield* writeDocViaApi(world, id, "notes/a", { a: 1 }, { ifMatch: "0" });
          assert.strictEqual(created.status, 200, JSON.stringify(created.body));
          assert.strictEqual(created.body["doc"].rev, 1);
          assert.strictEqual(created.headers["etag"], '"1"');

          // Creating again with `If-Match: 0` is a conflict that names the revision.
          const clash = yield* writeDocViaApi(world, id, "notes/a", { a: 2 }, { ifMatch: "0" });
          assert.strictEqual(clash.status, 409, JSON.stringify(clash.body));
          assert.strictEqual(clash.body["error"], "conflict");
          assert.strictEqual(clash.body["rev"], 1);

          const read = yield* readDocViaApi(world, id, "notes/a");
          assert.strictEqual(read.status, 200);
          assert.deepEqual(read.body["doc"].data, { a: 1 });
          assert.strictEqual(read.headers["etag"], '"1"');

          const replaced = yield* writeDocViaApi(world, id, "notes/a", { a: 2 }, { ifMatch: "1" });
          assert.strictEqual(replaced.status, 200);
          assert.strictEqual(replaced.body["doc"].rev, 2);
          const stale = yield* writeDocViaApi(world, id, "notes/a", { a: 3 }, { ifMatch: "1" });
          assert.strictEqual(stale.status, 409);
          assert.strictEqual(stale.body["rev"], 2);
          assert.deepEqual((yield* readDocViaApi(world, id, "notes/a")).body["doc"].data, { a: 2 });

          const merged = yield* e2eApi(world, "owner", `/api/a/${id}/d/notes/a`, {
            method: "PATCH",
            json: { b: 3 },
            headers: { "If-Match": "2" },
          });
          assert.strictEqual(merged.status, 200, JSON.stringify(merged.body));
          assert.deepEqual((yield* readDocViaApi(world, id, "notes/a")).body["doc"].data, {
            a: 2,
            b: 3,
          });

          yield* writeDocViaApi(world, id, "other/b", { z: true }, { ifMatch: "0" });
          const listed = yield* e2eApi(world, "owner", `/api/a/${id}/d?prefix=notes/`);
          assert.deepEqual(
            (listed.body["docs"] as ReadonlyArray<any>).map((doc) => doc.path),
            ["notes/a"],
          );

          // The command sees the same revision and honours `--if-match`.
          const viaCli = yield* cliData(world, ["artifact", "doc-get", id, "notes/a"]);
          assert.strictEqual(viaCli.doc.rev, 3);
          const cliPut = yield* cliData(world, [
            "artifact",
            "doc-put",
            id,
            "notes/a",
            "--data",
            '{"from":"cli"}',
            "--if-match",
            "3",
          ]);
          assert.strictEqual(cliPut.doc.rev, 4);
          yield* cliFails(
            world,
            ["artifact", "doc-put", id, "notes/a", "--data", "{}", "--if-match", "3", "--json"],
            1,
          );

          const removed = yield* e2eApi(world, "owner", `/api/a/${id}/d/notes/a`, {
            method: "DELETE",
            headers: { "If-Match": "4" },
          });
          assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
          assert.strictEqual(removed.body["deleted"], true);
          assert.strictEqual((yield* readDocViaApi(world, id, "notes/a")).status, 404);

          // A viewer reads but never writes.
          yield* grantRole(world, id, "viewer", "viewer");
          assert.strictEqual((yield* readDocViaApi(world, id, "other/b", "viewer")).status, 200);
          const viewerPut = yield* writeDocViaApi(
            world,
            id,
            "other/b",
            { z: false },
            {
              ifMatch: "1",
              who: "viewer",
            },
          );
          assert.strictEqual(viewerPut.status, 403, JSON.stringify(viewerPut.body));
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E06 keeps private user documents and chats away from other accounts",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E06 private ${RUN}` });
          yield* grantRole(world, id, "editor", "editor");
          yield* grantRole(world, id, "viewer", "viewer");

          const me = yield* e2eApi(world, "editor", "/api/me");
          const editorId = String(me.body["accountId"]);
          assert.isAbove(editorId.length, 0);
          assert.notStrictEqual(editorId, "local");

          // The owner's private document is the owner's alone.
          const secret = yield* writeDocViaApi(
            world,
            id,
            "users/local/diary",
            { mood: "owner-secret" },
            {
              ifMatch: "0",
            },
          );
          assert.strictEqual(secret.status, 200, JSON.stringify(secret.body));
          const mine = yield* writeDocViaApi(
            world,
            id,
            `users/${editorId}/diary`,
            { mood: "editor-secret" },
            {
              ifMatch: "0",
              who: "editor",
            },
          );
          assert.strictEqual(mine.status, 200, JSON.stringify(mine.body));
          assert.deepEqual(
            (yield* readDocViaApi(world, id, `users/${editorId}/diary`, "editor")).body["doc"].data,
            { mood: "editor-secret" },
          );

          const peek = yield* readDocViaApi(world, id, "users/local/diary", "editor");
          assert.strictEqual(peek.status, 403, JSON.stringify(peek.body));
          assert.notInclude(JSON.stringify(peek.body), "owner-secret");
          const poke = yield* writeDocViaApi(
            world,
            id,
            "users/local/diary",
            { mood: "stolen" },
            {
              ifMatch: "1",
              who: "editor",
            },
          );
          assert.strictEqual(poke.status, 403);
          const ownerPeek = yield* readDocViaApi(world, id, `users/${editorId}/diary`);
          assert.strictEqual(ownerPeek.status, 403, JSON.stringify(ownerPeek.body));
          assert.notInclude(JSON.stringify(ownerPeek.body), "editor-secret");
          assert.strictEqual(
            (yield* readDocViaApi(world, id, "users/local/diary")).body["doc"].data.mood,
            "owner-secret",
          );

          // The lists show each account only its own private documents.
          const ownerList = yield* e2eApi(world, "owner", `/api/a/${id}/d`);
          const ownerPaths = (ownerList.body["docs"] as ReadonlyArray<any>).map((doc) => doc.path);
          assert.include(ownerPaths, "users/local/diary");
          assert.notInclude(ownerPaths, `users/${editorId}/diary`);
          const editorList = yield* e2eApi(world, "editor", `/api/a/${id}/d`);
          const editorPaths = (editorList.body["docs"] as ReadonlyArray<any>).map(
            (doc) => doc.path,
          );
          assert.include(editorPaths, `users/${editorId}/diary`);
          assert.notInclude(editorPaths, "users/local/diary");

          // A viewer cannot read another account's private document either, and a stranger sees
          // nothing at all.
          const viewerPeek = yield* readDocViaApi(world, id, "users/local/diary", "viewer");
          assert.strictEqual(viewerPeek.status, 403, JSON.stringify(viewerPeek.body));
          assert.strictEqual(
            (yield* readDocViaApi(world, id, "users/local/diary", "stranger")).status,
            404,
          );

          // Chats and comments are written through their own routes, never as plain documents.
          for (const who of ["owner", "editor"] as const) {
            const chat = yield* writeDocViaApi(
              world,
              id,
              "_chats/s1",
              { text: "hi" },
              {
                ifMatch: "0",
                who,
              },
            );
            assert.strictEqual(chat.status, 403, `${who}: ${JSON.stringify(chat.body)}`);
            const comment = yield* writeDocViaApi(
              world,
              id,
              "_comments/c1",
              { text: "hi" },
              {
                ifMatch: "0",
                who,
              },
            );
            assert.include([400, 403], comment.status, `${who}: ${JSON.stringify(comment.body)}`);
          }
          for (const path of ["_chats/s1", "_comments/c1"]) {
            assert.strictEqual((yield* readDocViaApi(world, id, path)).status, 404, path);
          }
          assert.include([400, 404], (yield* readDocViaApi(world, id, "_snapshot/s1")).status);
          const hidden = yield* writeDocViaApi(world, id, "_secret/x", { x: 1 }, { ifMatch: "0" });
          assert.strictEqual(hidden.status, 400, JSON.stringify(hidden.body));
          const traversal = yield* writeDocViaApi(
            world,
            id,
            "notes/%2e%2e/x",
            { x: 1 },
            { ifMatch: "0" },
          );
          assert.isAtLeast(traversal.status, 400);
          assert.isBelow(traversal.status, 500);
          const everything = ownerPaths.concat(editorPaths).join("\n");
          assert.notMatch(everything, /^_/mu);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E07 creates, replies to, resolves and deletes comments",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E07 comments ${RUN}` });
          yield* grantRole(world, id, "commenter", "commenter");
          yield* grantRole(world, id, "viewer", "viewer");
          yield* grantRole(world, id, "editor", "editor");
          const anchor = { line: 3, quote: "the zebra crossing" };

          const made = yield* e2eApi(world, "owner", `/api/a/${id}/comments`, {
            json: { text: "first thought", anchor },
          });
          assert.strictEqual(made.status, 200, JSON.stringify(made.body));
          const comment = made.body["comment"];
          assert.deepEqual(comment.anchor, anchor);
          assert.isFalse(comment.resolved);
          assert.strictEqual(comment.msgs.length, 1);
          assert.strictEqual(comment.msgs[0].text, "first thought");
          const cid = String(comment.id);

          const reply = yield* e2eApi(world, "commenter", `/api/a/${id}/comments/${cid}/reply`, {
            json: { text: "a reply" },
          });
          assert.strictEqual(reply.status, 200, JSON.stringify(reply.body));
          assert.deepEqual(
            (reply.body["comment"].msgs as ReadonlyArray<any>).map((msg) => msg.text),
            ["first thought", "a reply"],
          );

          // A viewer reads but cannot write.
          const viewerMake = yield* e2eApi(world, "viewer", `/api/a/${id}/comments`, {
            json: { text: "no" },
          });
          assert.strictEqual(viewerMake.status, 403, JSON.stringify(viewerMake.body));
          const viewerList = yield* e2eApi(world, "viewer", `/api/a/${id}/comments`);
          assert.strictEqual(viewerList.status, 200);
          assert.strictEqual(viewerList.body["comments"].length, 1);
          const viewerResolve = yield* e2eApi(
            world,
            "viewer",
            `/api/a/${id}/comments/${cid}/resolve`,
            {
              json: {},
            },
          );
          assert.strictEqual(viewerResolve.status, 403);

          // The command writes into the same thread list.
          const viaCli = yield* cliData(world, [
            "artifact",
            "comment",
            "create",
            id,
            "--text",
            "from the command",
          ]);
          const cliCid = String(viaCli.comment.id);
          const cliReply = yield* cliData(world, [
            "artifact",
            "comment",
            "reply",
            id,
            cliCid,
            "--text",
            "cli reply",
          ]);
          assert.strictEqual(cliReply.comment.msgs.length, 2);
          const cliList = yield* cliData(world, ["artifact", "comment", "list", id]);
          assert.strictEqual((cliList.comments as ReadonlyArray<any>).length, 2);

          const resolved = yield* e2eApi(world, "owner", `/api/a/${id}/comments/${cid}/resolve`, {
            json: {},
          });
          assert.strictEqual(resolved.status, 200, JSON.stringify(resolved.body));
          assert.isTrue(resolved.body["comment"].resolved);
          const listed = yield* e2eApi(world, "owner", `/api/a/${id}/comments`);
          const byId = new Map(
            (listed.body["comments"] as ReadonlyArray<any>).map((row) => [String(row.id), row]),
          );
          assert.isTrue(byId.get(cid).resolved);
          assert.isFalse(byId.get(cliCid).resolved);

          // A commenter cannot delete. An editor can.
          const commenterDelete = yield* e2eApi(
            world,
            "commenter",
            `/api/a/${id}/comments/${cid}`,
            {
              method: "DELETE",
            },
          );
          assert.strictEqual(commenterDelete.status, 403);
          const deleted = yield* e2eApi(world, "editor", `/api/a/${id}/comments/${cid}`, {
            method: "DELETE",
          });
          assert.strictEqual(deleted.status, 200, JSON.stringify(deleted.body));
          assert.strictEqual(deleted.body["deleted"], true);
          const left = yield* e2eApi(world, "owner", `/api/a/${id}/comments`);
          assert.deepEqual(
            (left.body["comments"] as ReadonlyArray<any>).map((row) => String(row.id)),
            [cliCid],
          );
          assert.strictEqual(
            (yield* e2eApi(world, "stranger", `/api/a/${id}/comments`)).status,
            404,
          );
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E08 exports a static ZIP over the API and the command without private data",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const id = yield* createArtifactViaApi(world, { title: `E08 export ${RUN}` });
          yield* mustCommit(world, id, {
            files: {
              "index.html": "<!doctype html><title>E08</title><h1>public page</h1>",
              "assets/app.css": "h1{margin:0}",
            },
          });
          yield* writeDocViaApi(
            world,
            id,
            "notes/public",
            { marker: "PUBLIC-DOC-MARKER" },
            { ifMatch: "0" },
          );
          yield* writeDocViaApi(
            world,
            id,
            "users/local/diary",
            { marker: "PRIVATE-USER-MARKER" },
            { ifMatch: "0" },
          );
          const made = yield* e2eApi(world, "owner", `/api/a/${id}/comments`, {
            json: { text: "PRIVATE-COMMENT-MARKER" },
          });
          assert.strictEqual(made.status, 200, JSON.stringify(made.body));

          const zip = yield* archive(world, id);
          assert.strictEqual(zip.status, 200);
          assert.strictEqual(zip.headers["content-type"], "application/zip");
          assert.include(zip.headers["content-disposition"] ?? "", "attachment");
          const files = unzip(zip.bytes);
          assert.includeMembers(Object.keys(files), ["index.html"]);
          for (const path of Object.keys(files)) {
            assert.notMatch(path, /^(?:_comments|_chats|_snapshot|users)\//u, path);
            assert.notMatch(path, /(?:^|\/)(?:\.env|\.git|\.ssh|node_modules)(?:\/|$)/u, path);
          }
          const all = Object.values(files).join("\n");
          assert.include(all, "PUBLIC-DOC-MARKER");
          assert.notInclude(all, "PRIVATE-USER-MARKER");
          assert.notInclude(all, "PRIVATE-COMMENT-MARKER");
          for (const secret of [
            "contract-token-0123456789",
            world.keys.rw,
            world.keys.ro,
            world.keys.node,
          ]) {
            assert.notInclude(all, secret);
            assert.notInclude(decode(zip.bytes), secret);
          }

          // The command writes the same entries.
          const out = join(world.work, `e08-${RUN}.zip`);
          const exported = yield* runPressbedCli(world, [
            "artifact",
            "export",
            id,
            "--out",
            out,
            "--json",
          ]);
          assert.strictEqual(exported.code, 0, exported.stderr + exported.stdout);
          const fromCli = unzip(new Uint8Array(readFileSync(out)));
          assert.deepEqual(Object.keys(fromCli).sort(), Object.keys(files).sort());
          assert.notInclude(Object.values(fromCli).join("\n"), "PRIVATE-USER-MARKER");

          // Nobody and a stranger get no archive.
          assert.strictEqual(
            (yield* e2eSend(world, "anon", `/f/${id}/archive`, { accept: "*/*" })).status,
            401,
          );
          assert.strictEqual(
            (yield* e2eSend(world, "stranger", `/f/${id}/archive`, { accept: "*/*" })).status,
            404,
          );
          // A viewer on the artifact may export, and gets the same scrub.
          yield* grantRole(world, id, "viewer", "viewer");
          const viewerZip = yield* e2eSend(world, "viewer", `/f/${id}/archive`, { accept: "*/*" });
          assert.strictEqual(viewerZip.status, 200);
          assert.notInclude(
            Object.values(unzip(viewerZip.bytes)).join("\n"),
            "PRIVATE-USER-MARKER",
          );
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E09 exports one postplan HTML page that loads nothing from a CDN",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const world = yield* World;
            const id = yield* createArtifactViaApi(world, { title: `E09 postplan ${RUN}` });
            yield* mustCommit(world, id, {
              files: {
                "index.html":
                  '<!doctype html><html><head><meta charset="utf-8"><title>E09</title>' +
                  "<style>body{font-family:system-ui}h1{color:#0a5}</style></head>" +
                  '<body><h1 id="title">E09 single page</h1><p>offline body</p></body></html>',
              },
            });

            const page = yield* archive(world, id, "?target=postplan");
            assert.strictEqual(page.status, 200);
            assert.include(page.headers["content-type"] ?? "", "text/html");
            assert.include(page.headers["content-disposition"] ?? "", "attachment");
            assert.include(page.headers["content-security-policy"] ?? "", "default-src 'none'");
            assert.include(page.text, "E09 single page");
            for (const host of [
              "cdn.tailwindcss.com",
              "fonts.googleapis.com",
              "fonts.gstatic.com",
              "cdnjs.cloudflare.com",
              "cdn.jsdelivr.net",
              "unpkg.com",
            ]) {
              assert.notInclude(page.text, host);
            }
            assert.notMatch(page.text, /<script[^>]+\ssrc=/iu);
            assert.notMatch(page.text, /<link[^>]+href=["']?https?:/iu);
            assert.include(page.text, "default-src 'none'");

            // The command writes the same page.
            const out = join(world.work, `e09-${RUN}.html`);
            const exported = yield* runPressbedCli(world, [
              "artifact",
              "export",
              id,
              "--target",
              "postplan",
              "--out",
              out,
              "--json",
            ]);
            assert.strictEqual(exported.code, 0, exported.stderr + exported.stdout);
            assert.strictEqual(readFileSync(out, "utf8"), page.text);

            // A real browser opens the page and asks the network for nothing.
            const browser = yield* launchBrowser;
            const context = yield* openSignedInContext(browser, world, "owner");
            const tab = yield* Effect.promise(() => context.newPage());
            const requests: Array<string> = [];
            const failures: Array<string> = [];
            tab.on("request", (request) => requests.push(request.url()));
            tab.on("pageerror", () => failures.push("pageerror"));
            tab.on("console", (message) => {
              if (message.type() === "error") failures.push(message.text());
            });
            yield* Effect.promise(() => tab.setContent(page.text, { waitUntil: "load" }));
            const heading = yield* Effect.promise(() => tab.locator("#title").innerText());
            assert.strictEqual(heading, "E09 single page");
            assert.deepEqual(
              requests.filter((url) => /^https?:/u.test(url)),
              [],
            );
            assert.deepEqual(failures, []);
          }),
        ),
      { timeout: 90_000 },
    );

    it.effect(
      "E23 drops git, node_modules, ssh keys, secrets and private documents from an export",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const marker = `E23-SECRET-${RUN}`;

          // The command skips them before they leave the machine.
          const dir = join(world.work, `e23-${RUN}`);
          for (const path of [".git", "node_modules/pkg", ".ssh", "pages"]) {
            mkdirSync(join(dir, path), { recursive: true });
          }
          writeFileSync(join(dir, "index.html"), "<!doctype html><title>E23</title><p>safe</p>");
          writeFileSync(join(dir, "pages", "two.html"), "<p>two</p>");
          writeFileSync(join(dir, ".git", "config"), marker);
          writeFileSync(join(dir, "node_modules", "pkg", "index.js"), marker);
          writeFileSync(join(dir, ".ssh", "id_ed25519"), marker);
          writeFileSync(join(dir, ".env"), `TOKEN=${marker}`);
          writeFileSync(join(dir, "server.pem"), marker);
          writeFileSync(join(world.work, `e23-outside-${RUN}.txt`), marker);
          symlinkSync(join(world.work, `e23-outside-${RUN}.txt`), join(dir, "link.txt"));

          const dry = yield* runPressbedCli(world, [
            "site",
            "put",
            dir,
            "--title",
            `E23 ${RUN}`,
            "--dry-run",
            "--json",
          ]);
          assert.strictEqual(dry.code, 0, dry.stderr + dry.stdout);
          assert.strictEqual(dry.json.dryRun, true);
          assert.strictEqual(dry.json.totalFiles, 2);
          const skipped = new Map(
            (dry.json.skipped as ReadonlyArray<any>).map((row) => [
              String(row.path),
              String(row.reason),
            ]),
          );
          for (const path of [".env", "server.pem"]) {
            assert.strictEqual(skipped.get(path), "secret-file", path);
          }
          for (const path of [".git", ".ssh", "node_modules"]) {
            assert.strictEqual(
              [...skipped].find(([name]) => name === path || name.startsWith(`${path}/`))?.[1],
              "excluded-directory",
              path,
            );
          }
          assert.strictEqual(skipped.get("link.txt"), "symlink-escape");
          assert.notInclude(dry.stdout, marker);

          const real = yield* runPressbedCli(world, [
            "site",
            "put",
            dir,
            "--title",
            `E23 ${RUN}`,
            "--json",
          ]);
          assert.strictEqual(real.code, 0, real.stderr + real.stdout);
          assert.strictEqual(real.json.fileCount, 2);
          assert.notInclude(real.stdout, marker);

          // The export of an artifact never carries git data or private documents, whichever way
          // they arrived. (The server does not scrub `.env`, `.ssh`, `node_modules` or `.pem`
          // files committed over the API: the command above drops them before upload.)
          const gitMark = `E23-GIT-${RUN}`;
          const id = yield* createArtifactViaApi(world, { title: `E23 export ${RUN}` });
          yield* mustCommit(world, id, {
            files: {
              "index.html": "<!doctype html><title>E23</title><p>safe</p>",
              ".git/config": gitMark,
              ".git/HEAD": gitMark,
            },
          });
          yield* writeDocViaApi(world, id, "users/local/private", { marker }, { ifMatch: "0" });
          const made = yield* e2eApi(world, "owner", `/api/a/${id}/comments`, {
            json: { text: marker },
          });
          assert.strictEqual(made.status, 200);
          const zip = yield* archive(world, id);
          assert.strictEqual(zip.status, 200);
          const files = unzip(zip.bytes);
          assert.include(Object.keys(files), "index.html");
          for (const path of Object.keys(files)) {
            assert.notMatch(
              path,
              /(?:^|\/)\.git(?:\/|$)|^(?:_comments|_chats|_snapshot|users)\//u,
              path,
            );
          }
          assert.notInclude(Object.values(files).join("\n"), marker);
          assert.notInclude(Object.values(files).join("\n"), gitMark);
          const page = yield* archive(world, id, "?target=postplan");
          assert.strictEqual(page.status, 200);
          assert.notInclude(page.text, marker);
          assert.notInclude(page.text, gitMark);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E28 serves the MCP artifact tools with key scope and role enforcement",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const { rw, ro, node } = world.keys;

          const hello = yield* mcp(world, rw, "initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "e2e", version: "1" },
          });
          assert.strictEqual(hello.status, 200, JSON.stringify(hello.body));
          assert.strictEqual(hello.body["jsonrpc"], "2.0");
          assert.strictEqual(hello.body["result"].serverInfo.name, "pressbed");

          // Who may speak at all.
          assert.strictEqual((yield* mcp(world, null, "tools/list")).status, 401);
          assert.strictEqual((yield* mcp(world, "not-a-real-key", "tools/list")).status, 401);
          assert.strictEqual((yield* mcp(world, node, "tools/list")).status, 403);

          const listNames = (reply: any): Array<string> =>
            (reply.body["result"].tools as ReadonlyArray<{ name: string }>).map(
              (entry) => entry.name,
            );
          const rwNames = listNames(yield* mcp(world, rw, "tools/list"));
          const roNames = listNames(yield* mcp(world, ro, "tools/list"));
          assert.includeMembers(rwNames, [
            "artifact_create",
            "artifact_commit",
            "artifact_doc_put",
            "artifact_delete",
            "comment_create",
          ]);
          assert.includeMembers(roNames, ["artifact_list", "artifact_get", "artifact_doc_get"]);
          for (const name of [
            "artifact_create",
            "artifact_commit",
            "artifact_doc_put",
            "artifact_delete",
          ]) {
            assert.notInclude(roNames, name);
          }

          // A read-write key drives a whole artifact.
          const created = toolOk(
            yield* tool(world, rw, "artifact_create", { title: `E28 mcp ${RUN}` }),
          );
          const ref = String(created.artifact.id);
          const committed = toolOk(
            yield* tool(world, rw, "artifact_commit", {
              ref,
              files: { "index.html": "<p>from mcp</p>" },
              msg: "mcp",
            }),
          );
          assert.strictEqual(committed.version.n, 1);
          const put = toolOk(
            yield* tool(world, rw, "artifact_doc_put", {
              ref,
              path: "notes/a",
              data: { ok: true },
              ifMatch: 0,
            }),
          );
          assert.strictEqual(put.doc.rev, 1);
          const doc = toolOk(yield* tool(world, rw, "artifact_doc_get", { ref, path: "notes/a" }));
          assert.deepEqual(doc.doc.data, { ok: true });
          const file = toolOk(
            yield* tool(world, rw, "artifact_read_file", { ref, path: "index.html" }),
          );
          assert.strictEqual(file.content, "<p>from mcp</p>");
          const comment = toolOk(
            yield* tool(world, rw, "comment_create", { ref, text: "via mcp" }),
          );
          assert.strictEqual(comment.comment.msgs[0].text, "via mcp");
          const versions = toolOk(yield* tool(world, rw, "artifact_versions", { ref }));
          assert.strictEqual(versions.head, 1);

          // The same artifact is visible over REST.
          const rest = yield* e2eApi(world, "owner", `/api/a/${ref}/f/index.html`);
          assert.strictEqual(rest.body["content"], "<p>from mcp</p>");

          // A read-only key reads and is refused a write.
          const seen = toolOk(yield* tool(world, ro, "artifact_get", { ref }));
          assert.strictEqual(seen.artifact.id, ref);
          assert.deepEqual(
            toolOk(yield* tool(world, ro, "artifact_doc_get", { ref, path: "notes/a" })).doc.data,
            {
              ok: true,
            },
          );
          for (const [name, args] of [
            ["artifact_create", { title: "no" }],
            ["artifact_doc_put", { ref, path: "notes/b", data: {}, ifMatch: 0 }],
            ["artifact_commit", { ref, files: { "x.txt": "x" }, base: 1 }],
            ["artifact_delete", { ref }],
          ] as const) {
            const refused = yield* tool(world, ro, name, args);
            assert.strictEqual(refused.status, 403, `${name}: ${JSON.stringify(refused.body)}`);
            assert.strictEqual(refused.body["error"].code, -32001, name);
          }
          assert.strictEqual(
            (yield* e2eApi(world, "owner", `/api/a/${ref}/d/notes/b`)).status,
            404,
          );

          // A tool that does not exist is an error, and a missing artifact is not found.
          const unknown = yield* tool(world, rw, "artifact_no_such_tool");
          assert.isTrue(
            unknown.status >= 400 ||
              unknown.body["error"] !== undefined ||
              unknown.body["result"]?.isError === true,
          );
          const missing = yield* tool(world, rw, "artifact_get", { ref: "no-such-artifact" });
          assert.isTrue(
            missing.status === 404 || missing.body["result"]?.isError === true,
            JSON.stringify(missing.body),
          );

          // The delete tool works for the read-write key.
          toolOk(yield* tool(world, rw, "artifact_delete", { ref }));
          assert.strictEqual((yield* e2eApi(world, "owner", `/api/a/${ref}`)).status, 404);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E33 keeps the node key and command inside the pairing and poll contract",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const { node, ro, rw } = world.keys;
          const options = { key: node } as const;

          // `node status` names the adapter and never prints the key or a real host.
          const status = yield* runPressbedCli(
            world,
            ["node", "status", "--json", "--host", "box-1"],
            options,
          );
          assert.strictEqual(status.code, 0, status.stderr + status.stdout);
          assert.strictEqual(status.json.ok, true);
          assert.strictEqual(status.json.host, "box-1");
          assert.strictEqual(status.json.base, world.origin);
          assert.strictEqual(status.json.adapter, "http");
          assert.strictEqual(status.json.triggerMinRole, 4);
          assert.match(String(status.json.t3Url), /^http:\/\/127\.0\.0\.1:/u);
          assert.notInclude(status.stdout + status.stderr, node);

          // Pairing needs a T3 that answers. Here none does, and the command says so.
          const pair = yield* runPressbedCli(world, ["node", "pair", "--json", "--host", "box-1"], {
            ...options,
            env: { T3CODE_HOME: join(world.home, "no-such-t3") },
          });
          assert.strictEqual(pair.code, 1, pair.stderr + pair.stdout);
          assert.strictEqual(pair.json.ok, false);
          assert.include(String(pair.json.error), "T3 pairing failed");
          assert.notInclude(pair.stdout + pair.stderr, node);

          // The command refuses every unsafe setting before it talks to anyone.
          const help = yield* runPressbedCli(world, ["node", "--help"], options);
          assert.strictEqual(help.code, 0);
          assert.include(help.stdout, "pressbed node start");
          assert.include(help.stdout, "PRESSBED_NODE_TRIGGER_MIN_ROLE");
          const unknown = yield* cliFails(world, ["node", "no-such-command"], 2, options);
          assert.include(unknown.stderr + unknown.stdout, "unknown command");
          for (const host of ["has space", "../x", "-lead", "h".repeat(80)]) {
            const refused = yield* runPressbedCli(
              world,
              ["node", "status", "--json", "--host", host],
              options,
            );
            assert.notStrictEqual(refused.code, 0, host);
            assert.include(refused.stdout + refused.stderr, "--host", host);
          }
          for (const role of ["commenter", "2", "0", "nobody"]) {
            const refused = yield* runPressbedCli(
              world,
              ["node", "status", "--json", "--host", "box-1"],
              {
                ...options,
                env: { PRESSBED_NODE_TRIGGER_MIN_ROLE: role },
              },
            );
            assert.notStrictEqual(refused.code, 0, role);
            assert.include(
              (refused.stdout + refused.stderr).toLowerCase(),
              "trigger min role",
              role,
            );
          }
          const farT3 = yield* runPressbedCli(
            world,
            ["node", "status", "--json", "--host", "box-1"],
            {
              ...options,
              env: { PRESSBED_NODE_T3_URL: "http://203.0.113.9:3773" },
            },
          );
          assert.notStrictEqual(farT3.code, 0);
          const farBase = yield* runPressbedCli(
            world,
            ["node", "status", "--json", "--host", "box-1"],
            {
              ...options,
              env: { PRESSBED_BASE_URL: "http://203.0.113.9:8080" },
            },
          );
          assert.notStrictEqual(farBase.code, 0);
          const noT3 = yield* runPressbedCli(
            world,
            ["node", "status", "--json", "--host", "box-1", "--adapter", "cli"],
            {
              ...options,
              env: { PATH: "", PRESSBED_NODE_T3_BINARY: join(world.home, "no-such-t3-binary") },
            },
          );
          assert.notStrictEqual(noT3.code, 0);

          // The poll route is open to the node key only.
          const poll = yield* e2eApi(world, { key: node }, "/api/events/poll");
          assert.strictEqual(poll.status, 200, JSON.stringify(poll.body));
          assert.isArray(poll.body["events"]);
          assert.isNumber(poll.body["nextSeq"]);
          const later = yield* e2eApi(
            world,
            { key: node },
            `/api/events/poll?after=${poll.body["nextSeq"]}`,
          );
          assert.strictEqual(later.status, 200, JSON.stringify(later.body));
          assert.isAtLeast(later.body["nextSeq"], poll.body["nextSeq"]);
          assert.strictEqual((yield* e2eApi(world, { key: ro }, "/api/events/poll")).status, 403);
          assert.strictEqual((yield* e2eApi(world, "anon", "/api/events/poll")).status, 401);

          // A node key reads artifacts, and may not mint keys, delete, or speak MCP.
          assert.strictEqual((yield* e2eApi(world, { key: node }, "/api/a")).status, 200);
          const mint = yield* e2eApi(world, { key: node }, "/api/api-keys", {
            json: { name: "e2e-escalate", scope: "rw" },
          });
          assert.strictEqual(mint.status, 403, JSON.stringify(mint.body));
          const id = yield* createArtifactViaApi(world, { title: `E33 node ${RUN}` });
          const del = yield* e2eApi(world, { key: node }, `/api/a/${id}`, { method: "DELETE" });
          assert.strictEqual(del.status, 403, JSON.stringify(del.body));
          assert.strictEqual((yield* e2eApi(world, "owner", `/api/a/${id}`)).status, 200);
          assert.strictEqual((yield* mcp(world, node, "tools/list")).status, 403);
          assert.notStrictEqual(rw, node);
        }),
      { timeout: 90_000 },
    );

    it.effect(
      "E59 pages and filters many artifacts by folder, tag and archive state",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const tag = `pg${RUN}`;
          const folder = `e59-${RUN}`;
          const word = `quokkaflux${RUN}`;
          const ids: Array<string> = [];
          for (let index = 0; index < 5; index += 1) {
            const id = yield* createArtifactViaApi(world, {
              title: `E59 ${word} item ${index}`,
              folder: index < 3 ? folder : `${folder}-other`,
            });
            const tagged = yield* e2eApi(world, "owner", `/api/drafts/${id}`, {
              method: "PATCH",
              json: { addTags: index < 4 ? [tag, "e59"] : ["e59"] },
            });
            assert.strictEqual(tagged.status, 200, JSON.stringify(tagged.body));
            ids.push(id);
          }
          const rowIds = (reply: any): ReadonlyArray<string> =>
            (reply.body["drafts"] as ReadonlyArray<any>).map((row) => String(row.draftId));

          // Pages of two walk the whole set once, newest first, with no repeats.
          const seen: Array<string> = [];
          for (const offset of [0, 2, 4]) {
            const page = yield* e2eApi(
              world,
              "owner",
              `/api/drafts?tag=${tag}&limit=2&offset=${offset}`,
            );
            assert.strictEqual(page.status, 200, JSON.stringify(page.body));
            assert.strictEqual(page.body["total"], 4);
            assert.strictEqual(page.body["limit"], 2);
            assert.strictEqual(page.body["hasMore"], offset === 0);
            seen.push(...rowIds(page));
          }
          assert.strictEqual(seen.length, 4);
          assert.deepEqual([...seen].sort(), ids.slice(0, 4).sort());
          assert.strictEqual(new Set(seen).size, 4);

          // A second tag narrows nothing away from the shared tag, and a search that matches
          // nothing answers an empty page, not an error.
          const shared = yield* e2eApi(world, "owner", `/api/drafts?tag=e59&limit=50`);
          assert.deepEqual([...rowIds(shared)].sort(), [...ids].sort());
          const none = yield* e2eApi(world, "owner", `/api/drafts?q=nosuchterm${RUN}`);
          assert.strictEqual(none.status, 200);
          assert.deepEqual(rowIds(none), []);
          assert.strictEqual(none.body["total"], 0);

          // Filter by tag removal and by folder.
          const stripped = yield* e2eApi(world, "owner", `/api/drafts/${ids[3]}`, {
            method: "PATCH",
            json: { removeTags: [tag] },
          });
          assert.strictEqual(stripped.status, 200, JSON.stringify(stripped.body));
          assert.strictEqual(
            (yield* e2eApi(world, "owner", `/api/drafts?tag=${tag}`)).body["total"],
            3,
          );
          const inFolder = yield* e2eApi(world, "owner", `/api/a?folder=${folder}`);
          assert.deepEqual(
            (inFolder.body["artifacts"] as ReadonlyArray<any>).map((row) => String(row.id)).sort(),
            ids.slice(0, 3).sort(),
          );
          const other = yield* e2eApi(world, "owner", `/api/a?folder=${folder}-other`);
          assert.deepEqual(
            (other.body["artifacts"] as ReadonlyArray<any>).map((row) => String(row.id)).sort(),
            ids.slice(3).sort(),
          );

          // Archive one and it leaves the default view.
          yield* e2eApi(world, "owner", `/api/drafts/${ids[0]}`, {
            method: "PATCH",
            json: { archived: true },
          });
          const active = yield* e2eApi(world, "owner", `/api/drafts?tag=e59&limit=50`);
          assert.notInclude(rowIds(active), ids[0]);
          assert.include(
            rowIds(yield* e2eApi(world, "owner", `/api/drafts?tag=e59&archived=1&limit=50`)),
            ids[0],
          );

          // The same tag and search work through MCP.
          const listed = toolOk(
            yield* tool(world, world.keys.ro, "pressbed_list", { tag, limit: 1 }),
          );
          assert.strictEqual(listed.drafts.length, 1);
          assert.strictEqual(listed.total, 2);
          const searched = toolOk(
            yield* tool(world, world.keys.ro, "pressbed_search", { query: `nosuchterm${RUN}` }),
          );
          assert.strictEqual(searched.total, 0);

          // A stranger sees none of them.
          assert.strictEqual((yield* e2eApi(world, "stranger", `/api/a/${ids[1]}`)).status, 404);
        }),
      { timeout: 90_000 },
    );
  });
});
