/**
 * Realtime over a real `main.ts` child process: the event stream and its long-poll twin, cursor
 * replay, per-event access, the selective `revoked` frame, presence, the stream pool, the passive
 * Tailscale read bridge, agent machine heartbeats, capabilities and the staged shutdown.
 */
/* oxlint-disable typescript/no-explicit-any -- frames and replies are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import type { Scope } from "effect";
import { IncomingMessage, request as httpRequest, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadArtifactAssets } from "../src/artifacts/bundle.ts";
import { shellScript } from "../src/artifacts/registry.ts";
import { answering, send as sendReply } from "../src/http/server.ts";
import {
  api,
  csrfOf,
  firstCookie,
  send,
  Server,
  serverLayer,
  startServer,
  StartError,
} from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
  "--trust-tailscale-identity",
  "--tailscale-viewer",
];

const SAME_ORIGIN = { "Sec-Fetch-Site": "same-origin" };
const reader = (login: string) => ({ "Tailscale-User-Login": login, ...SAME_ORIGIN });
const READER = "reader@example.test";
const EDITOR = "editor@example.test";

const JsonValue = Schema.fromJsonString(Schema.Any);
const parseJson = Schema.decodeUnknownSync(JsonValue);

interface Frame {
  readonly id: string | undefined;
  readonly event: string | undefined;
  readonly data: any;
  readonly raw: string;
}

/** The frames in a stream's text; comment lines (`: ready`, `: ping`) are not frames. */
const framesOf = (text: string): ReadonlyArray<Frame> =>
  text
    .split("\n\n")
    .filter((block) => block.trim() !== "" && !block.startsWith(":"))
    .map((block) => {
      const lines = block.split("\n");
      const field = (name: string) =>
        lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
      const data = field("data");
      return {
        id: field("id"),
        event: field("event"),
        data: data === undefined ? undefined : parseJson(data),
        raw: block,
      };
    });

interface Stream {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: () => string;
  readonly ended: () => boolean;
  readonly close: () => void;
}

interface OpenOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly proxy?: boolean;
  readonly token?: string | null;
}

/** Open an event stream; it closes with the scope. */
const open = (
  server: Running,
  path: string,
  options: OpenOptions = {},
): Effect.Effect<Stream, StartError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<Stream, StartError>((resume) => {
      const token = options.token === undefined ? "contract-token-0123456789" : options.token;
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
        ...options.headers,
      };
      const outgoing = httpRequest(
        {
          host: "127.0.0.1",
          port: options.proxy === true ? server.proxyPort : server.port,
          path,
          headers,
        },
        (incoming) => {
          let text = "";
          let done = false;
          incoming.setEncoding("utf8");
          incoming.on("data", (chunk: string) => {
            text += chunk;
          });
          incoming.on("end", () => {
            done = true;
          });
          incoming.on("close", () => {
            done = true;
          });
          const flat: Record<string, string> = {};
          for (const [name, value] of Object.entries(incoming.headers)) {
            flat[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
          }
          resume(
            Effect.succeed({
              status: incoming.statusCode ?? 0,
              headers: flat,
              text: () => text,
              ended: () => done,
              close: () => outgoing.destroy(),
            }),
          );
        },
      );
      outgoing.on("error", () => resume(Effect.fail(new StartError({ message: "stream failed" }))));
      outgoing.end();
    }),
    (stream) => Effect.sync(stream.close),
  );

/** Poll a condition on real time; true when it held before the deadline. */
const until = (check: () => boolean, millis = 8000): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const end = Date.now() + millis;
    while (Date.now() < end) {
      if (check()) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return check();
  });

const pause = (millis: number): Effect.Effect<void> =>
  Effect.promise(() => new Promise((resolve) => setTimeout(resolve, millis)));

const docs = (stream: Stream) => framesOf(stream.text()).filter((frame) => frame.event === "doc");

/** Start a chat through its own capability: the generic document route refuses `_chats/*`. */
const chat = (server: Running, id: string) =>
  Effect.gen(function* () {
    const res = yield* api(server, `/api/a/${id}/chat`, {
      json: { host: "box-1", title: "secret plan", text: "secret question" },
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return `_chats/${String(res.body["chat"].sid)}`;
  });

const create = (server: Running, title = "Live") =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/a", { json: { title, visibility: "private" } });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["artifact"].id);
  });

const putDoc = (server: Running, id: string, path: string, body: unknown, rev?: number) =>
  Effect.gen(function* () {
    const res = yield* api(server, `/api/a/${id}/d/${path}`, {
      method: "PUT",
      json: body,
      headers: rev === undefined ? {} : { "If-Match": String(rev) },
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res;
  });

/** Run one statement on the server's database, as a fixture does. */
const sql = (server: Running, text: string, params: ReadonlyArray<string | number> = []) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(server.dir, "data", "pressbed.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(text).run(...params);
    db.close();
  });

/** A document row and its log row, as a writer that is not the owner would leave them. */
const seedDoc = (server: Running, id: string, path: string, body: unknown, rev = 1) =>
  Effect.gen(function* () {
    const text = JSON.stringify(body);
    yield* sql(
      server,
      `INSERT INTO artifact_docs (draft_id, path, rev, body, size_bytes, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, 'seed', '2026-01-01T00:00:00.000Z')`,
      [id, path, rev, text, text.length],
    );
    yield* sql(
      server,
      `INSERT INTO artifact_events (draft_id, kind, path, actor, payload_json, created_at)
       VALUES (?, 'doc.put', ?, 'seed', ?, ?)`,
      [id, path, JSON.stringify({ rev }), Date.now()],
    );
  });

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

/** Sign in with the bootstrap token: the session cookie pair and a way to sign out again. */
const signIn = (server: Running) =>
  Effect.gen(function* () {
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const res = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: form({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: "contract-token-0123456789",
      }),
      headers: { ...FORM, Cookie: firstCookie(page) },
    });
    assert.strictEqual(res.status, 303);
    const pair = (res.headers["set-cookie"] ?? "")
      .split(/, (?=[A-Za-z_-]+=)/u)
      .map((line) => line.split(";")[0] ?? "")
      .find((item) => item.startsWith("pressbed_session=") && item.length > 17);
    assert.isDefined(pair);
    const cookie = String(pair);
    const signOut = Effect.gen(function* () {
      const dash = yield* send(server, "/dashboard", {
        accept: "text/html",
        token: null,
        headers: { Cookie: cookie },
      });
      const out = yield* send(server, "/auth/sign-out", {
        method: "POST",
        accept: "text/html",
        token: null,
        body: form({ csrf: csrfOf(dash.text) }),
        headers: { ...FORM, Cookie: cookie },
      });
      assert.strictEqual(out.status, 303);
    });
    return { cookie, signOut };
  });

const grant = (server: Running, id: string, login: string, role: string) =>
  Effect.gen(function* () {
    const res = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
      json: { type: "email", value: login, role },
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  });

const headOf = (server: Running, id: string) =>
  Effect.map(api(server, `/api/events/poll?a=${id}`), (res) => Number(res.body["nextSeq"]));

describe("event stream", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("over HTTP", (it) => {
    it.effect(
      "sends `: ready` first, then doc events with the wire shape and an id line",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            const stream = yield* open(server, `/api/events?a=${id}`);
            assert.strictEqual(stream.status, 200);
            assert.match(stream.headers["content-type"] ?? "", /^text\/event-stream/u);
            assert.strictEqual(stream.headers["cache-control"], "no-store");
            assert.isUndefined(stream.headers["content-encoding"]);
            assert.isTrue(yield* until(() => stream.text().startsWith(": ready\n\n")));
            yield* api(server, `/api/a/${id}/d/notes/a`, { method: "PUT", json: { x: 1 } });
            assert.isTrue(yield* until(() => docs(stream).length === 1));
            const frame = docs(stream)[0]!;
            assert.strictEqual(frame.id, String(frame.data.seq));
            assert.deepEqual(Object.keys(frame.data).sort(), [
              "a",
              "by",
              "data",
              "seq",
              "time",
              "type",
            ]);
            assert.strictEqual(frame.data.type, "doc");
            assert.strictEqual(frame.data.a, id);
            assert.match(frame.data.time, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u);
            assert.strictEqual(frame.data.data.path, "notes/a");
            assert.strictEqual(frame.data.data.v, 1);
            assert.strictEqual(frame.data.data.deleted, false);
            assert.notInclude(stream.text(), '"was"');
          }),
        ),
      30_000,
    );

    it.effect(
      "sends version, meta and delete events and never leaks `was`",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            const stream = yield* open(server, `/api/events?a=${id}`);
            yield* api(server, `/api/a/${id}/v`, { json: { base: 0, files: { "a.txt": "a" } } });
            yield* api(server, `/api/a/${id}`, { method: "PATCH", json: { title: "Renamed" } });
            yield* api(server, `/api/a/${id}`, { method: "DELETE" });
            assert.isTrue(
              yield* until(() => framesOf(stream.text()).some((frame) => frame.event === "delete")),
            );
            const types = framesOf(stream.text()).map((frame) => frame.event);
            assert.includeMembers(types, ["version", "meta", "delete"]);
            const version = framesOf(stream.text()).find((frame) => frame.event === "version")!;
            assert.deepEqual(Object.keys(version.data.data).sort(), ["head", "title"]);
            assert.notInclude(stream.text(), "was");
          }),
        ),
      30_000,
    );

    it.effect(
      "answers the same events by stream, by long-poll and by cursor replay",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            const head = yield* headOf(server, id);
            const live = yield* open(server, `/api/events?a=${id}`);
            yield* putDoc(server, id, "notes/a", 1, 0);
            yield* putDoc(server, id, "notes/a", 2, 1);
            assert.isTrue(yield* until(() => docs(live).length === 2));
            const seen = docs(live).map((frame) => frame.data);

            const polled = yield* api(server, `/api/events/poll?a=${id}&since=${head}&timeout=2`);
            assert.strictEqual(polled.status, 200);
            // Replay sends the current state of a document once; the live stream sent each change.
            assert.strictEqual(polled.body["events"].length, 1);
            assert.deepEqual(polled.body["events"][0], seen[1]);
            assert.strictEqual(polled.body["nextSeq"], seen[1].seq);

            for (const replay of [
              { path: `/api/events?a=${id}&since=${head}`, headers: {} },
              { path: `/api/events?a=${id}`, headers: { "Last-Event-ID": String(head) } },
              // The header wins over the query.
              {
                path: `/api/events?a=${id}&since=${seen[1].seq}`,
                headers: { "Last-Event-ID": String(head) },
              },
            ]) {
              const stream = yield* open(server, replay.path, { headers: replay.headers });
              assert.isTrue(yield* until(() => docs(stream).length >= 1), replay.path);
              yield* pause(150);
              assert.deepEqual(
                docs(stream).map((frame) => frame.data),
                [seen[1]],
                replay.path,
              );
            }
          }),
        ),
      30_000,
    );

    it.effect(
      "starts at the live head for a missing or invalid cursor",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            yield* putDoc(server, id, "notes/old", 1, 0);
            for (const headers of [
              {},
              { "Last-Event-ID": "not-a-number" },
              { "Last-Event-ID": "-4" },
            ]) {
              const stream = yield* open(server, `/api/events?a=${id}&since=abc`, { headers });
              assert.isTrue(yield* until(() => stream.text().startsWith(": ready")));
              yield* pause(150);
              assert.lengthOf(docs(stream), 0, JSON.stringify(headers));
            }
            const first = yield* api(server, `/api/events/poll?a=${id}`);
            assert.deepEqual(first.body["events"], []);
            assert.isAbove(first.body["nextSeq"], 0);
          }),
        ),
      30_000,
    );

    it.effect(
      "keeps `_chats/*` to the owner and `users/*` to its own account",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            yield* grant(server, id, READER, "viewer");
            const head = yield* headOf(server, id);
            const owner = yield* open(server, `/api/events?a=${id}`);
            const viewer = yield* open(server, `/api/events?a=${id}`, {
              token: null,
              proxy: true,
              headers: reader(READER),
            });
            assert.strictEqual(viewer.status, 200);
            const chatPath = yield* chat(server, id);
            yield* putDoc(server, id, "users/local/mine", "mine");
            yield* putDoc(server, id, "notes/open", "open");
            assert.isTrue(yield* until(() => docs(owner).length >= 3));
            assert.isTrue(yield* until(() => docs(viewer).length >= 1));
            yield* pause(200);
            assert.deepEqual(
              docs(owner).map((frame) => frame.data.data.path),
              [chatPath, "users/local/mine", "notes/open"],
            );
            assert.deepEqual(
              docs(viewer).map((frame) => frame.data.data.path),
              ["notes/open"],
            );
            assert.notInclude(viewer.text(), "secret");
            // The long-poll applies the same rule.
            const polled = yield* api(server, `/api/events/poll?a=${id}&since=${head}&timeout=2`, {
              token: null,
              proxy: true,
              headers: reader(READER),
            });
            assert.deepEqual(
              polled.body["events"].map((event: any) => event.data.path),
              ["notes/open"],
            );
          }),
        ),
      30_000,
    );

    it.effect(
      "keeps another account's chat from the artifact owner",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            const owner = yield* open(server, `/api/events?a=${id}`);
            // A chat that belongs to someone else, first in the log; then the owner's own chat.
            yield* seedDoc(server, id, "_chats/foreign", {
              owner: "someone-else",
              title: "not yours",
              msgs: [{ by: "someone-else", text: "foreign-secret" }],
            });
            const mine = yield* chat(server, id);
            assert.isTrue(yield* until(() => docs(owner).length >= 1));
            yield* pause(1500);
            assert.deepEqual(
              docs(owner).map((frame) => frame.data.data.path),
              [mine],
            );
            assert.notInclude(owner.text(), "foreign-secret");
            // The replay applies the same rule.
            const replay = yield* open(server, `/api/events?a=${id}&since=0`);
            assert.isTrue(yield* until(() => docs(replay).length >= 1));
            yield* pause(300);
            assert.deepEqual(
              docs(replay).map((frame) => frame.data.data.path),
              [mine],
            );
            assert.notInclude(replay.text(), "foreign-secret");
          }),
        ),
      30_000,
    );

    it.effect(
      "ends a stream whose session signed out, instead of falling back to the passive header",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            yield* grant(server, id, READER, "viewer");
            const session = yield* signIn(server);
            // A session cookie and a same-origin Tailscale header on one request: the session wins.
            const stream = yield* open(server, `/api/events?a=${id}`, {
              token: null,
              proxy: true,
              headers: { ...reader(READER), Cookie: session.cookie },
            });
            assert.strictEqual(stream.status, 200);
            assert.isTrue(yield* until(() => stream.text().startsWith(": ready")));
            yield* session.signOut;
            // Any access change makes every stream check its reader again.
            yield* grant(server, id, EDITOR, "editor");
            assert.isTrue(yield* until(() => stream.text().includes("event: revoked")));
            assert.isTrue(yield* until(() => stream.ended()));
          }),
        ),
      30_000,
    );

    it.effect(
      "revokes a stream when an artifact that never bumped its epoch is deleted outright",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            const stream = yield* open(server, `/api/events?a=${id}`);
            assert.isTrue(yield* until(() => stream.text().startsWith(": ready")));
            // Let the hub take its baseline with the artifact in place, and with an epoch of zero:
            // from here the epoch sum is 0 whether the artifact stands or is gone.
            yield* sql(server, "UPDATE drafts SET revocation_epoch = 0 WHERE draft_id = ?", [id]);
            yield* pause(2500);
            assert.notInclude(stream.text(), "event: revoked");
            yield* sql(server, "DELETE FROM drafts WHERE draft_id = ?", [id]);
            // Well inside the 25 second ping: the one-second epoch tick sees the draft count move.
            assert.isTrue(yield* until(() => stream.text().includes("event: revoked"), 6000));
            assert.isTrue(yield* until(() => stream.ended()));
          }),
        ),
      30_000,
    );

    it.effect(
      "answers a poll with a lease it does not hold as it answers a missing artifact",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          const stranger = { token: null, proxy: true, headers: reader("stranger@example.test") };
          const probe = (ref: string, options: Record<string, any> = {}) =>
            api(server, `/api/events/poll?a=${ref}&lease=anything&since=0&timeout=1`, options);
          const missing = yield* probe("no-such-artifact", stranger);
          const private_ = yield* probe(id, stranger);
          assert.strictEqual(missing.status, 404);
          assert.strictEqual(private_.status, 404);
          assert.deepEqual(private_.body, missing.body);
          // The owner holds no such lease either: nothing says "revoked" or leaks anything.
          const own = yield* probe(id);
          assert.strictEqual(own.status, 404);
          assert.isUndefined(own.body["revoked"]);
        }),
      30_000,
    );

    it.effect(
      "sends `event: revoked` only to the reader whose own role dropped",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            yield* grant(server, id, READER, "viewer");
            yield* grant(server, id, EDITOR, "editor");
            const owner = yield* open(server, `/api/events?a=${id}`);
            const viewer = yield* open(server, `/api/events?a=${id}`, {
              token: null,
              proxy: true,
              headers: reader(READER),
            });
            const editor = yield* open(server, `/api/events?a=${id}`, {
              token: null,
              proxy: true,
              headers: reader(EDITOR),
            });
            assert.isTrue(
              yield* until(() => [owner, viewer, editor].every((s) => s.text() !== "")),
            );
            const removed = yield* api(server, `/api/drafts/${id}/sharing/grants`, {
              method: "DELETE",
              json: { type: "email", value: READER },
            });
            assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
            assert.isTrue(yield* until(() => viewer.text().includes("event: revoked")));
            assert.isTrue(yield* until(() => viewer.ended()));
            // Nobody else is told, and nobody else is cut off: the next write reaches them both.
            yield* putDoc(server, id, "notes/after", "still here");
            assert.isTrue(
              yield* until(() => docs(owner).length === 1 && docs(editor).length === 1),
            );
            for (const stream of [owner, editor]) {
              assert.notInclude(stream.text(), "revoked");
              assert.isFalse(stream.ended());
            }
            assert.lengthOf(docs(viewer), 0);
          }),
        ),
      30_000,
    );

    it.effect(
      "answers the long-poll with `revoked` once the grant is gone",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          const viewer = { token: null, proxy: true, headers: reader(READER) };
          const before = yield* api(server, `/api/events/poll?a=${id}`, viewer);
          assert.strictEqual(before.status, 200);
          assert.isUndefined(before.body["revoked"]);
          yield* api(server, `/api/drafts/${id}/sharing/grants`, {
            method: "DELETE",
            json: { type: "email", value: READER },
          });
          const after = yield* api(server, `/api/events/poll?a=${id}&since=0&timeout=1`, viewer);
          // A stranger no longer sees the artifact at all: either the 404 or the revoked reply.
          assert.isTrue(
            after.status === 404 || after.body["revoked"] === true,
            JSON.stringify(after),
          );
        }),
      30_000,
    );

    it.effect(
      "tells readers who is here, without an id line, on join and on leave",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            yield* grant(server, id, READER, "viewer");
            yield* grant(server, id, EDITOR, "editor");
            const hereFrames = (stream: Stream) =>
              framesOf(stream.text()).filter((frame) => frame.event === "here");
            const first = yield* open(server, `/api/events?a=${id}&here`, {
              token: null,
              proxy: true,
              headers: reader(READER),
            });
            assert.isTrue(yield* until(() => hereFrames(first).length >= 1));
            const second = yield* open(server, `/api/events?a=${id}&here`, {
              token: null,
              proxy: true,
              headers: reader(EDITOR),
            });
            assert.isTrue(yield* until(() => hereFrames(second).length >= 1));
            const joined = hereFrames(second).at(-1)!;
            assert.isUndefined(joined.id);
            assert.strictEqual(joined.data.seq, 0);
            assert.strictEqual(joined.data.type, "here");
            assert.deepEqual(joined.data.data, [EDITOR, READER]);
            first.close();
            assert.isTrue(yield* until(() => hereFrames(second).at(-1)?.data.data.length === 1));
            assert.deepEqual(hereFrames(second).at(-1)?.data.data, [EDITOR]);
          }),
        ),
      30_000,
    );

    it.effect(
      "ignores `here` without an artifact or without a same-origin request",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            const bare = yield* open(server, "/api/events?here");
            const cross = yield* open(server, `/api/events?a=${id}&here`, {
              headers: { "Sec-Fetch-Site": "cross-site" },
            });
            yield* pause(300);
            for (const stream of [bare, cross]) {
              assert.strictEqual(stream.status, 200);
              assert.notInclude(stream.text(), "event: here");
            }
          }),
        ),
      30_000,
    );
  });
});

describe("stream pool", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("per principal", (it) => {
    it.effect(
      "allows 8 streams per user, answers the 9th with 503 and Retry-After",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* Server;
            const id = yield* create(server);
            yield* grant(server, id, READER, "viewer");
            const streams: Array<Stream> = [];
            for (let index = 0; index < 8; index += 1) {
              const stream = yield* open(server, `/api/events?a=${id}`);
              assert.strictEqual(stream.status, 200, `stream ${index}`);
              streams.push(stream);
            }
            const ninth = yield* send(server, `/api/events?a=${id}`, {
              accept: "text/event-stream",
              headers: { Connection: "close" },
            });
            assert.strictEqual(ninth.status, 503);
            assert.strictEqual(ninth.headers["retry-after"], "2");
            // Another user has a pool of their own.
            const other = yield* open(server, `/api/events?a=${id}`, {
              token: null,
              proxy: true,
              headers: reader(READER),
            });
            assert.strictEqual(other.status, 200);
            // Closing one gives the place back.
            streams[0]?.close();
            let admitted = 0;
            for (let attempt = 0; attempt < 40 && admitted !== 200; attempt += 1) {
              const retry = yield* open(server, `/api/events?a=${id}`);
              admitted = retry.status;
              if (admitted !== 200) {
                yield* pause(100);
              }
            }
            assert.strictEqual(admitted, 200);
          }),
        ),
      30_000,
    );
  });
});

describe("passive Tailscale read bridge", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("on the proxy listener", (it) => {
    const read = (server: Running, path: string, options: Record<string, any> = {}) =>
      api(server, path, { token: null, proxy: true, headers: reader(READER), ...options });

    it.effect(
      "serves a role-1 reader the GET reads and nothing private",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          yield* putDoc(server, id, "notes/open", "open");
          const chatPath = yield* chat(server, id);
          yield* putDoc(server, id, "users/local/mine", "mine");

          assert.strictEqual((yield* read(server, `/api/a/${id}`)).status, 200);
          const doc = yield* read(server, `/api/a/${id}/d/notes/open`);
          assert.strictEqual(doc.status, 200, JSON.stringify(doc.body));
          assert.strictEqual((yield* read(server, `/api/events/poll?a=${id}`)).status, 200);
          const head = yield* send(server, `/api/a/${id}`, {
            method: "HEAD",
            token: null,
            proxy: true,
            headers: reader(READER),
          });
          assert.strictEqual(head.status, 200);

          for (const path of [chatPath, "users/local/mine"]) {
            const res = yield* read(server, `/api/a/${id}/d/${path}`);
            assert.notStrictEqual(res.status, 200, path);
            assert.notInclude(JSON.stringify(res.body), "secret");
            assert.notInclude(JSON.stringify(res.body), "mine");
          }
        }),
      30_000,
    );

    it.effect(
      "never serves a passive reader the users/ts:<login> documents the bridge names for them",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          const own = `users/ts:${READER}/pref`;
          yield* seedDoc(server, id, own, "passive-secret");
          yield* seedDoc(server, id, "notes/open", "open");

          const got = yield* read(server, `/api/a/${id}/d/${own}`);
          assert.notStrictEqual(got.status, 200);
          assert.notInclude(JSON.stringify(got.body), "passive-secret");
          const listed = yield* read(server, `/api/a/${id}/d`);
          assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
          const paths = listed.body["docs"].map((doc: any) => doc.path);
          assert.include(paths, "notes/open");
          assert.notInclude(paths, own);
          assert.notInclude(JSON.stringify(listed.body), "passive-secret");
        }),
      30_000,
    );

    it.effect(
      "does not fall back to the passive header when a Bearer key is invalid",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          assert.strictEqual((yield* read(server, `/api/a/${id}`)).status, 200);
          for (const path of [`/api/a/${id}`, `/api/a/${id}/d`, `/api/a/${id}/d/notes/open`]) {
            const res = yield* read(server, path, { token: "not-a-real-key" });
            assert.strictEqual(res.status, 401, path);
          }
          const poll = yield* read(server, `/api/events/poll?a=${id}`, { token: "not-a-real-key" });
          assert.strictEqual(poll.status, 401);
        }),
      30_000,
    );

    it.effect(
      "refuses a cross-site, same-site or header-less request",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          for (const path of [`/api/a/${id}`, `/api/events/poll?a=${id}`, `/api/events?a=${id}`]) {
            for (const site of ["cross-site", "same-site", "none", undefined]) {
              const res = yield* send(server, path, {
                token: null,
                proxy: true,
                accept: "*/*",
                headers: {
                  "Tailscale-User-Login": READER,
                  ...(site === undefined ? {} : { "Sec-Fetch-Site": site }),
                },
              });
              assert.include([401, 403], res.status, `${path} ${String(site)}`);
            }
          }
        }),
      30_000,
    );

    it.effect(
      "refuses the direct listener, even when the header says same-origin",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          for (const path of [`/api/a/${id}`, `/api/events/poll?a=${id}`, `/api/events?a=${id}`]) {
            const res = yield* send(server, path, {
              token: null,
              accept: "*/*",
              headers: reader(READER),
            });
            assert.include([401, 403], res.status, path);
          }
        }),
      30_000,
    );

    it.effect(
      "never lets a passive reader write",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          yield* grant(server, id, READER, "viewer");
          const tries: ReadonlyArray<readonly [string, string, unknown]> = [
            ["PUT", `/api/a/${id}/d/notes/x`, { x: 1 }],
            ["POST", `/api/a/${id}/v`, { base: 0, files: { "a.txt": "a" } }],
            ["DELETE", `/api/a/${id}`, undefined],
            ["POST", "/api/machines/heartbeat", { host: "box-1" }],
          ];
          for (const [method, path, json] of tries) {
            const res = yield* send(server, path, {
              method,
              token: null,
              proxy: true,
              accept: "*/*",
              headers: reader(READER),
              ...(json === undefined ? {} : { json }),
            });
            assert.include([401, 403], res.status, `${method} ${path}`);
          }
          const docs = yield* api(server, `/api/a/${id}/d`);
          assert.deepEqual(docs.body["docs"], []);
        }),
      30_000,
    );

    it.effect(
      "refuses a stranger who holds no grant",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* create(server);
          const res = yield* read(server, `/api/events/poll?a=${id}`, {
            headers: reader("stranger@example.test"),
          });
          assert.include([401, 403, 404], res.status);
          const doc = yield* read(server, `/api/a/${id}`, {
            headers: reader("stranger@example.test"),
          });
          assert.include([401, 403, 404], doc.status);
        }),
      30_000,
    );
  });
});

const ArrayJson = Schema.fromJsonString(Schema.Array(Schema.Any));
const parseArray = Schema.decodeUnknownSync(ArrayJson);

describe("agent machines", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("heartbeat and list", (it) => {
    const keyOf = (server: Running, scope: string) =>
      Effect.gen(function* () {
        const made = yield* api(server, "/api/api-keys", { json: { name: scope, scope } });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        return String(made.body["token"]);
      });

    it.effect(
      "takes a node-scope heartbeat and lists the caller's machines by host",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const node = yield* keyOf(server, "node");
          for (const host of ["box-b", "box-a"]) {
            const beat = yield* api(server, "/api/machines/heartbeat", {
              token: node,
              json: { host },
            });
            assert.strictEqual(beat.status, 200, JSON.stringify(beat.body));
            assert.strictEqual(beat.body["host"], host);
            assert.match(beat.body["seen"], /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u);
          }
          // A second beat renews the row; it never adds one.
          yield* api(server, "/api/machines/heartbeat", { token: node, json: { host: "box-a" } });
          const listed = yield* send(server, "/api/machines");
          assert.strictEqual(listed.status, 200);
          const rows = parseArray(listed.text);
          assert.deepEqual(
            rows.map((row: any) => row.host),
            ["box-a", "box-b"],
          );
          assert.deepEqual(Object.keys(rows[0]).sort(), ["host", "seen"]);
          // A node key may beat, but may not list.
          assert.strictEqual((yield* send(server, "/api/machines", { token: node })).status, 403);
        }),
      30_000,
    );

    it.effect(
      "refuses a read-only key and a bad host",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const ro = yield* keyOf(server, "ro");
          const refused = yield* api(server, "/api/machines/heartbeat", {
            token: ro,
            json: { host: "box-1" },
          });
          assert.strictEqual(refused.status, 403);
          const anonymous = yield* api(server, "/api/machines/heartbeat", {
            token: null,
            json: { host: "box-1" },
          });
          assert.strictEqual(anonymous.status, 401);
          for (const body of [
            { host: "bad host" },
            { host: "-leading" },
            { host: "" },
            { host: "a".repeat(64) },
            { host: 7 },
            {},
          ]) {
            const res = yield* api(server, "/api/machines/heartbeat", { json: body });
            assert.strictEqual(res.status, 400, JSON.stringify(body));
            assert.strictEqual(res.body["error"], "a machine heartbeat needs one plain host name");
          }
          const big = yield* send(server, "/api/machines/heartbeat", {
            body: JSON.stringify({ host: "box-1", pad: "x".repeat(5000) }),
            headers: { "Content-Type": "application/json" },
          });
          assert.include([400, 413], big.status);
        }),
      30_000,
    );
  });
});

describe("capabilities", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("with a site origin", (it) => {
    it.effect(
      "advertises streams and interactive artifacts",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const res = yield* api(server, "/api/capabilities");
          assert.strictEqual(res.status, 200, JSON.stringify(res.body));
          assert.strictEqual(res.body["sse"], true);
          assert.strictEqual(res.body["poll"], true);
          assert.strictEqual(res.body["artifacts"], "interactive");
          const anonymous = yield* api(server, "/api/capabilities", { token: null });
          assert.strictEqual(anonymous.status, 401);
        }),
      30_000,
    );
  });

  it.layer(serverLayer())("without a site origin", (it) => {
    it.effect(
      "advertises static artifacts",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const res = yield* api(server, "/api/capabilities");
          assert.strictEqual(res.status, 200, JSON.stringify(res.body));
          assert.strictEqual(res.body["artifacts"], "static");
        }),
      30_000,
    );
  });
});

describe("long streams and shutdown", () => {
  it.live(
    "keeps a stream past the read timeout, then drains it on SIGTERM",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* startServer({ args: [...SITE_ARGS, "--read-timeout", "1"] });
          const id = yield* create(server);
          const stream = yield* open(server, `/api/events?a=${id}`);
          const head = yield* headOf(server, id);
          const poll = Effect.runPromise(
            api(server, `/api/events/poll?a=${id}&since=${head}&timeout=30`),
          );
          // Three idle seconds pass the 1s socket timeout: the stream and the poll both stand.
          yield* pause(3000);
          assert.isFalse(stream.ended());
          yield* api(server, `/api/a/${id}/d/notes/late`, { method: "PUT", json: { x: 1 } });
          assert.isTrue(yield* until(() => docs(stream).length === 1));
          const first = yield* Effect.promise(() => poll);
          assert.strictEqual(first.status, 200);

          const stopped = Date.now();
          const exited = new Promise<void>((resolve) => server.child.once("exit", () => resolve()));
          const waiting = Effect.runPromise(
            api(server, `/api/events/poll?a=${id}&since=${head + 100}&timeout=30`),
          );
          yield* pause(200);
          server.child.kill("SIGTERM");
          assert.isTrue(yield* until(() => stream.ended(), 6000));
          assert.include(stream.text(), ": bye");
          yield* Effect.promise(() => exited);
          // 1.5s to tell the streams, then at most 10s for requests: well inside the 20s grace.
          assert.isBelow(Date.now() - stopped, 12_000);
          const ended = yield* Effect.promise(() => waiting);
          assert.include([0, 200], ended.status);
        }),
      ),
    60_000,
  );
});

describe("a client that leaves before the reply is piped", () => {
  const watched = () => {
    const calls: Array<string> = [];
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        calls.push("cancelled");
      },
    });
    return { calls, stream };
  };
  const reply = (stream: ReadableStream<Uint8Array>) => ({
    status: 200,
    headers: [["Content-Type", "text/event-stream"]] as ReadonlyArray<readonly [string, string]>,
    stream,
  });

  it.effect("cancels the stream of a response whose socket is already gone", () =>
    Effect.gen(function* () {
      const { calls, stream } = watched();
      const response = new ServerResponse(new IncomingMessage(new Socket()));
      response.destroy();
      yield* sendReply(response, false, reply(stream), () => true);
      yield* Effect.promise(() => Promise.resolve());
      assert.deepEqual(calls, ["cancelled"]);
    }),
  );

  it.effect("cancels a reply that was interrupted between producing it and piping it", () =>
    Effect.gen(function* () {
      const { calls, stream } = watched();
      const fiber = yield* Effect.forkChild(
        answering(Effect.succeed(reply(stream)), () => Effect.never),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      yield* Effect.promise(() => Promise.resolve());
      assert.deepEqual(calls, ["cancelled"]);
    }),
  );

  it.effect("leaves a stream alone once a reader holds it", () =>
    Effect.gen(function* () {
      const { calls, stream } = watched();
      const reader = stream.getReader();
      yield* answering(Effect.succeed(reply(stream)), () => Effect.void);
      yield* Effect.promise(() => Promise.resolve());
      assert.deepEqual(calls, []);
      reader.releaseLock();
    }),
  );
});

describe("the Artifact Shell script", () => {
  it("stops watching when the poll says the lease is unknown", () => {
    loadArtifactAssets({});
    const script = new TextDecoder().decode(shellScript() ?? new Uint8Array());
    assert.match(script, /\/api\/events\/poll/u);
    assert.match(script, /status\s*===\s*404/u);
  });
});
