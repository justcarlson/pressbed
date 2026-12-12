/**
 * Black-box tests of `pressbed worker` and `pressbed reindex`: the bundled command runs as a real
 * subprocess. Most tests use a real server, real ffmpeg and ffprobe, and a real Chromium; the
 * OpenAI-compatible endpoints and the lease checks use small local mock servers. The worker gets
 * its own `TMPDIR`, so each test can prove that no temp file is left.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { createHash } from "node:crypto";
import { api, send, startServer } from "../../server/test/support/blackbox.ts";
import type { Running } from "../../server/test/support/blackbox.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import { bypassEntry, chromeArgs } from "../src/worker-shot.ts";
import { Cli, exec, isRecord, observe, put } from "./support/cli.ts";
import type { Result, Side } from "./support/cli.ts";

const siteLayer = Layer.effect(
  Cli,
  Effect.gen(function* () {
    // oxlint-disable-next-line executor/no-effect-escape-hatch -- a server that will not start fails the whole suite
    const server = yield* startServer({
      args: [
        "--site-host",
        "127.0.0.1",
        "--site-port",
        "{sitePort}",
        "--site-base-url",
        "http://127.0.0.1:{sitePort}",
      ],
    }).pipe(Effect.orDie);
    const home = yield* tempDir;
    const work = yield* tempDir;
    return { server, home, work, base: `http://127.0.0.1:${server.port}`, ids: new Map() };
  }),
);

// --- Small helpers -------------------------------------------------------------------------------

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const parse = (text: string): Readonly<Record<string, unknown>> => {
  const value = Option.getOrUndefined(decodeJson(text));
  return isRecord(value) ? value : {};
};
const record = (result: Result): Readonly<Record<string, unknown>> =>
  isRecord(result.json) ? result.json : {};
const sub = (value: unknown, name: string): Readonly<Record<string, unknown>> => {
  const found = isRecord(value) ? value[name] : undefined;
  return isRecord(found) ? found : {};
};
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const toolWorks = (name: string): boolean => spawnSync(name, ["-version"]).status === 0;
const HAVE_FFMPEG = toolWorks("ffmpeg") && toolWorks("ffprobe");
const CHROMIUM = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"].find(
  (name) => spawnSync(name, ["--version"]).status === 0,
);

/** A short clip made by ffmpeg: a test pattern, with a sine tone when `audio` is true. */
const makeVideo = (file: string, audio: boolean): void => {
  const made = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=duration=2:size=320x240:rate=10",
    ...(audio ? ["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "aac"] : []),
    "-c:v",
    "mpeg4",
    "-pix_fmt",
    "yuv420p",
    "-shortest",
    file,
  ]);
  assert.strictEqual(made.status, 0, String(made.stderr));
};

interface ZipEntryIn {
  readonly name: string;
  readonly data: string;
  /** An uncompressed size to claim in the directory, to test that the reader never inflates. */
  readonly claimSize?: number;
}

/** A stored (uncompressed) ZIP with a UTF-8 name flag. */
const makeZip = (entries: ReadonlyArray<ZipEntryIn>): Buffer => {
  const locals: Array<Buffer> = [];
  const central: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x800, 8);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(entry.claimSize ?? data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

// --- Mock servers --------------------------------------------------------------------------------

interface Hit {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly body?: Buffer | string;
  readonly type?: string;
}

interface Mock {
  readonly port: number;
  readonly hits: Array<Hit>;
}

/** A local HTTP server that records each request and answers with what `handler` says. */
const mock = (handler: (hit: Hit, hits: ReadonlyArray<Hit>) => Reply) =>
  Effect.acquireRelease(
    Effect.callback<Mock & { readonly stop: () => void }>((resume) => {
      const hits: Array<Hit> = [];
      const server = createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const hit: Hit = {
            method: req.method ?? "GET",
            url: req.url ?? "/",
            headers: req.headers,
            body: Buffer.concat(chunks),
          };
          hits.push(hit);
          const reply = handler(hit, hits);
          const body = reply.json === undefined ? (reply.body ?? "") : JSON.stringify(reply.json);
          res.writeHead(reply.status ?? 200, {
            "Content-Type":
              reply.type ?? (reply.json === undefined ? "text/plain" : "application/json"),
          });
          res.end(body);
        });
      });
      // A WebSocket handshake is a hit too: the SSRF test needs to see one.
      server.on("upgrade", (req, socket) => {
        hits.push({
          method: "UPGRADE",
          url: req.url ?? "/",
          headers: req.headers,
          body: Buffer.alloc(0),
        });
        socket.destroy();
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        resume(
          Effect.succeed({
            port,
            hits,
            stop: () => {
              server.closeAllConnections();
              server.close();
            },
          }),
        );
      });
      return Effect.void;
    }),
    (running) => Effect.sync(() => running.stop()),
  );

/** An OpenAI-compatible mock: chat completions and audio transcriptions. */
const llmMock = (summary: string, transcription: string) =>
  mock((hit) =>
    hit.url.endsWith("/chat/completions")
      ? { json: { choices: [{ message: { content: summary } }] } }
      : hit.url.endsWith("/audio/transcriptions")
        ? { json: { text: transcription } }
        : { status: 404, json: { error: "unknown" } },
  );

// --- Pressbed fixtures ---------------------------------------------------------------------------

const workerKey = (server: Running) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", {
      json: { name: "worker-key", scope: "worker" },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["token"]);
  });

/** Upload `data` and commit it as a private file draft. The draft ID. */
const commitFile = (server: Running, data: Uint8Array, mime: string, filename: string) =>
  Effect.gen(function* () {
    const stored = yield* api(server, `/api/blobs/${sha256(data)}`, {
      method: "PUT",
      bytes: data,
      headers: { "Content-Type": mime },
    });
    assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
    const made = yield* api(server, "/api/files", {
      json: {
        sha256: sha256(data),
        filename,
        mimeType: mime,
        title: filename,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["draft"]["draftId"]);
  });

const draftOf = (server: Running, id: string) =>
  Effect.map(api(server, `/api/drafts/${id}`), (res) => sub(res.body, "draft"));

interface WorkerRun {
  readonly result: Result;
  /** The `TMPDIR` of the run, to look for files that were left behind. */
  readonly tmp: string;
  readonly seconds: number;
}

/** Run `pressbed worker --once --json` with its own temp folder. */
const runWorker = (
  side: Side,
  token: string,
  env: Readonly<Record<string, string | null>> = {},
  args: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const tmp = yield* tempDir;
    const started = Date.now();
    const out = yield* exec(side, ["worker", "--once", "--json", "--poll-ms", "200", ...args], {
      env: { PRESSBED_API_KEY: token, TMPDIR: tmp, ...env },
    });
    const [result] = observe(side, out);
    return { result, tmp, seconds: (Date.now() - started) / 1000 } satisfies WorkerRun;
  });

const assertClean = (run: WorkerRun): void => {
  const left = readdirSync(run.tmp).filter((name) => name.startsWith("pressbed-"));
  assert.deepStrictEqual(left, [], "the worker left temp files");
};

const assertOk = (run: WorkerRun): Readonly<Record<string, unknown>> => {
  assert.strictEqual(run.result.code, 0, run.result.stderr);
  const body = record(run.result);
  assert.strictEqual(body["ok"], true, run.result.stdout);
  return body;
};

const TEXT = "alpha line\nbeta line\ngamma line about quokkas\n";
const llmEnv = (llm: Mock): Readonly<Record<string, string>> => ({
  PRESSBED_WORKER_LLM_BASE_URL: `http://127.0.0.1:${llm.port}/v1`,
  PRESSBED_WORKER_LLM_MODEL: "mock-model",
  PRESSBED_WORKER_LLM_API_KEY: "llm-secret-key",
});

/** A transcriber program: prints `words`, or exits with `code`. */
const transcriber = (dir: string, name: string, body: string): string => {
  const file = join(dir, name);
  writeFileSync(file, body);
  return `${process.execPath} ${file} {input}`;
};

describe("site shot proxy bypass", () => {
  it("always names the port, so other ports on the site host go to the dead proxy", () => {
    assert.strictEqual(
      bypassEntry(new URL("https://sites.example.com/s/t/")),
      "sites.example.com:443",
    );
    assert.strictEqual(bypassEntry(new URL("http://sites.example.com/")), "sites.example.com:80");
    assert.strictEqual(
      bypassEntry(new URL("https://sites.example.com:8443/")),
      "sites.example.com:8443",
    );
    assert.strictEqual(bypassEntry(new URL("http://127.0.0.1:9129/s/t/")), "127.0.0.1:9129");
    assert.strictEqual(bypassEntry(new URL("http://[::1]/")), "[::1]:80");
  });
});

describe("the screenshot browser command line", () => {
  const args = chromeArgs({
    dir: "/tmp/profile",
    host: "sites.example.com",
    hostPort: "sites.example.com:443",
    root: false,
  });

  it("blocks direct WebRTC UDP with both policy flags", () => {
    assert.include(args, "--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    assert.include(args, "--webrtc-ip-handling-policy=disable_non_proxied_udp");
  });

  it("keeps the dead proxy, the host rule and the loopback bypass limit", () => {
    assert.include(args, "--proxy-server=http://127.0.0.1:9");
    assert.include(args, "--proxy-bypass-list=<-loopback>;sites.example.com:443");
    assert.include(args, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE sites.example.com");
    assert.notInclude(args, "--no-sandbox");
    assert.include(
      chromeArgs({ dir: "/tmp/p", host: "h", hostPort: "h:80", root: true }),
      "--no-sandbox",
    );
  });
});

describe("cli worker", () => {
  it.layer(siteLayer, { timeout: 240_000 })("worker", (it) => {
    it.effect(
      "answers --help and refuses bad numbers",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const help = yield* exec(side, ["worker", "--help"]);
          assert.strictEqual(help.code, 0);
          assert.include(help.stdout, "--once");
          assert.include(help.stdout, "--concurrency");
          const high = yield* exec(side, ["worker", "--once", "--concurrency", "99"]);
          assert.strictEqual(high.code, 2, high.stderr);
          assert.include(high.stderr, "--concurrency");
          const word = yield* exec(side, ["worker", "--once", "--poll-ms", "soon"]);
          assert.strictEqual(word.code, 2, word.stderr);
          const noRef = yield* exec(side, ["reindex"]);
          assert.strictEqual(noRef.code, 2, noRef.stderr);
        }),
      120_000,
    );

    it.effect(
      "stops with an error when the server refuses the key",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const run = yield* runWorker(side, "not-a-real-key-0123456789");
            assert.notStrictEqual(run.result.code, 0);
            assert.strictEqual(record(run.result)["ok"], false, run.result.stdout);
            assert.isBelow(run.seconds, 20);
          }),
        ),
      120_000,
    );

    it.effect(
      "indexes a text file and writes a summary with the LLM endpoint",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const llm = yield* llmMock("A note about quokkas.", "unused");
            const id = yield* commitFile(side.server, Buffer.from(TEXT), "text/plain", "notes.txt");
            const run = yield* runWorker(side, token, llmEnv(llm));
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assert.strictEqual(body["lost"], 0);
            assert.strictEqual(body["processed"], 3);
            assertClean(run);

            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["pipelineStatus"], "done");
            assert.strictEqual(draft["autoSummary"], "A note about quokkas.");
            assert.strictEqual(sub(draft, "mediaMeta")["lineCount"], 3);
            assert.strictEqual(sub(draft, "mediaMeta")["byteCount"], Buffer.byteLength(TEXT));

            assert.strictEqual(llm.hits.length, 1);
            const hit = llm.hits[0];
            assert.strictEqual(hit?.headers["authorization"], "Bearer llm-secret-key");
            const sent = parse(String(hit?.body));
            assert.strictEqual(sent["model"], "mock-model");
            assert.include(JSON.stringify(sent["messages"]), "gamma line about quokkas");
            // The Pressbed key never goes to the LLM endpoint.
            assert.notInclude(String(hit?.body), token);
            assert.notInclude(JSON.stringify(hit?.headers), token);
          }),
        ),
      120_000,
    );

    it.effect(
      "summarizes the configured entry page of a site, not index.html",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const llm = yield* llmMock("A page about wombats.", "unused");
            const page = Buffer.from(
              "<!doctype html><title>Home</title><p>The entry page talks about wombats.</p>",
            );
            const stored = yield* api(side.server, `/api/blobs/${sha256(page)}`, {
              method: "PUT",
              bytes: page,
              headers: { "Content-Type": "application/octet-stream" },
            });
            assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
            const made = yield* api(side.server, "/api/sites", {
              json: {
                files: [{ path: "home.html", sha256: sha256(page) }],
                entry: "home.html",
                title: "Entry site",
              },
            });
            assert.strictEqual(made.status, 201, JSON.stringify(made.body));
            const id = String(made.body["draft"]["draftId"]);
            const run = yield* runWorker(side, token, {
              ...llmEnv(llm),
              PRESSBED_WORKER_CHROMIUM: "/nonexistent/chromium",
            });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assertClean(run);
            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["autoSummary"], "A page about wombats.");
            assert.include(String(llm.hits[0]?.body), "talks about wombats");
          }),
        ),
      120_000,
    );

    it.effect(
      "skips a step whose tool is missing and still finishes the pipeline",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const id = yield* commitFile(
              side.server,
              Buffer.from("not really a video"),
              "video/mp4",
              "clip.mp4",
            );
            const run = yield* runWorker(side, token, {
              PRESSBED_WORKER_FFMPEG: "/nonexistent/ffmpeg",
              PRESSBED_WORKER_FFPROBE: "/nonexistent/ffprobe",
            });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assert.isAtLeast(Number(body["skipped"]), 4);
            assertClean(run);
            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["pipelineStatus"], "done");
            assert.deepStrictEqual(draft["derivatives"], {});
          }),
        ),
      120_000,
    );

    it.effect(
      "lists a ZIP without inflating it and draws an escaped SVG card",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const zip = makeZip([
              { name: "docs/readme.md", data: "# hello\n" },
              { name: "docs/a&b<c>.txt", data: "x" },
              { name: "src/quokkafile.ts", data: "export {};\n" },
              { name: "empty/", data: "" },
              { name: "big/forged.bin", data: "tiny", claimSize: 0xfffffff0 },
            ]);
            const id = yield* commitFile(side.server, zip, "application/zip", "bundle.zip");
            const run = yield* runWorker(side, token);
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assert.isBelow(run.seconds, 30);
            assertClean(run);

            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["pipelineStatus"], "done");
            const listing = sub(sub(draft, "mediaMeta"), "zip");
            assert.strictEqual(listing["total"], 5);
            assert.strictEqual(listing["truncated"], false);
            assert.include(JSON.stringify(listing["names"]), "docs/readme.md");
            const card = sub(sub(draft, "derivatives"), "zip_card");
            assert.strictEqual(card["width"], 960);
            assert.strictEqual(card["height"], 540);

            const svg = yield* send(side.server, `/f/${id}/derivatives/zip_card`, {
              accept: "*/*",
            });
            assert.strictEqual(svg.status, 200);
            const text = svg.text;
            assert.include(text, "<svg");
            assert.include(text, "a&amp;b&lt;c&gt;.txt");
            assert.notInclude(text, "a&b<c>");
            assert.include(text, "4.0 GiB");

            // The names inside the archive reach the search index.
            const found = yield* api(side.server, "/api/drafts?view=active&q=quokkafile");
            assert.include(JSON.stringify(found.body["drafts"]), id);
          }),
        ),
      120_000,
    );

    it.effect(
      "probes and thumbnails a video, transcribes it and summarizes the words",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            assert.isTrue(HAVE_FFMPEG, "ffmpeg and ffprobe must be installed to run this test");
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const llm = yield* llmMock("A clip with a tone.", "unused");
            const dir = yield* tempDir;
            makeVideo(join(dir, "clip.mp4"), true);
            const data = (yield* Effect.sync(
              () => spawnSync("cat", [join(dir, "clip.mp4")]).stdout,
            )) as Buffer;
            const id = yield* commitFile(side.server, data, "video/mp4", "clip.mp4");
            const command = transcriber(
              dir,
              "say.mjs",
              'console.log("heard words in the clip");\n',
            );
            const run = yield* runWorker(side, token, {
              ...llmEnv(llm),
              PRESSBED_WORKER_TRANSCRIBE_CMD: command,
            });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assert.strictEqual(body["processed"], 5);
            assertClean(run);

            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["pipelineStatus"], "done");
            const meta = sub(draft, "mediaMeta");
            assert.strictEqual(meta["hasVideo"], true);
            assert.strictEqual(meta["hasAudio"], true);
            assert.strictEqual(meta["width"], 320);
            assert.strictEqual(meta["height"], 240);
            assert.isAtLeast(Number(meta["durationSeconds"]), 1);
            assert.isAtMost(Number(meta["durationSeconds"]), 3);
            const poster = sub(sub(draft, "derivatives"), "poster");
            assert.strictEqual(poster["width"], 320);
            assert.strictEqual(draft["transcript"], "heard words in the clip");
            assert.strictEqual(draft["autoSummary"], "A clip with a tone.");
            assert.include(
              JSON.stringify(llm.hits[0]?.body.toString("utf8")),
              "heard words in the clip",
            );

            const image = yield* send(side.server, `/f/${id}/derivatives/poster`, {
              accept: "*/*",
            });
            assert.strictEqual(image.status, 200);
            assert.include(String(image.headers["content-type"]), "image/jpeg");
          }),
        ),
      120_000,
    );

    it.effect(
      "treats exit 4 of the transcriber as an empty transcript",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            assert.isTrue(HAVE_FFMPEG, "ffmpeg and ffprobe must be installed to run this test");
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const dir = yield* tempDir;
            makeVideo(join(dir, "tone.mp4"), true);
            const data = (yield* Effect.sync(
              () => spawnSync("cat", [join(dir, "tone.mp4")]).stdout,
            )) as Buffer;
            const id = yield* commitFile(side.server, data, "video/mp4", "tone.mp4");
            const command = transcriber(dir, "quiet.mjs", "process.exit(4);\n");
            const run = yield* runWorker(side, token, { PRESSBED_WORKER_TRANSCRIBE_CMD: command });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assertClean(run);
            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["pipelineStatus"], "done");
            assert.strictEqual(draft["transcript"] ?? "", "");
          }),
        ),
      120_000,
    );

    it.effect(
      "skips the transcript of a silent video and never starts the transcriber",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            assert.isTrue(HAVE_FFMPEG, "ffmpeg and ffprobe must be installed to run this test");
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const dir = yield* tempDir;
            makeVideo(join(dir, "mute.mp4"), false);
            const data = (yield* Effect.sync(
              () => spawnSync("cat", [join(dir, "mute.mp4")]).stdout,
            )) as Buffer;
            const id = yield* commitFile(side.server, data, "video/mp4", "mute.mp4");
            const marker = join(dir, "ran.txt");
            const command = transcriber(
              dir,
              "marker.mjs",
              `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nconsole.log("words");\n`,
            );
            const run = yield* runWorker(side, token, { PRESSBED_WORKER_TRANSCRIBE_CMD: command });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assert.isAtLeast(Number(body["skipped"]), 1);
            assert.isFalse(existsSync(marker), "the transcriber ran for a video without audio");
            assertClean(run);
            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(sub(draft, "mediaMeta")["hasAudio"], false);
            assert.strictEqual(draft["pipelineStatus"], "done");
          }),
        ),
      120_000,
    );

    it.effect(
      "sends the audio to an OpenAI-compatible transcription endpoint",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            assert.isTrue(HAVE_FFMPEG, "ffmpeg and ffprobe must be installed to run this test");
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const asr = yield* llmMock("unused", "  words from the mock  ");
            const dir = yield* tempDir;
            makeVideo(join(dir, "talk.mp4"), true);
            const data = (yield* Effect.sync(
              () => spawnSync("cat", [join(dir, "talk.mp4")]).stdout,
            )) as Buffer;
            const id = yield* commitFile(side.server, data, "video/mp4", "talk.mp4");
            const run = yield* runWorker(side, token, {
              PRESSBED_WORKER_TRANSCRIBE_URL: `http://127.0.0.1:${asr.port}/v1/audio/transcriptions`,
              PRESSBED_WORKER_TRANSCRIBE_API_KEY: "asr-secret",
              PRESSBED_WORKER_TRANSCRIBE_MODEL: "asr-model",
            });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assertClean(run);
            assert.strictEqual(asr.hits.length, 1);
            const hit = asr.hits[0];
            assert.strictEqual(hit?.method, "POST");
            assert.strictEqual(hit?.headers["authorization"], "Bearer asr-secret");
            assert.match(String(hit?.headers["content-type"]), /^multipart\/form-data; boundary=/u);
            const form = hit?.body.toString("latin1") ?? "";
            assert.include(form, 'name="model"');
            assert.include(form, "asr-model");
            assert.include(form, 'filename="audio.mp3"');
            assert.strictEqual(Number(hit?.headers["content-length"]), hit?.body.length);
            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["transcript"], "words from the mock");
          }),
        ),
      120_000,
    );

    it.effect(
      "shoots a site with a real Chromium and blocks every other origin, WebSockets included",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            assert.isDefined(CHROMIUM, "a Chromium must be installed to run this test");
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const wrapperDir = yield* tempDir;
            const wrapper = join(wrapperDir, "chromium-wrapper.sh");
            // Chromium cannot nest its own sandbox inside the one of a CI container or a dev sandbox.
            writeFileSync(
              wrapper,
              `#!/bin/sh\nexec ${CHROMIUM ?? "chromium"} --no-sandbox --disable-crash-reporter "$@"\n`,
            );
            chmodSync(wrapper, 0o755);
            const foreign = yield* mock(() => ({ body: "x", type: "image/png" }));
            put(
              side,
              "shot/index.html",
              `<!doctype html><meta charset="utf-8"><title>Shot</title>` +
                `<body style="background:#123456;color:#fff"><h1>Hello</h1>` +
                `<img src="http://127.0.0.1:${foreign.port}/pixel.png">` +
                `<img src="logo.svg"><script>fetch("http://127.0.0.1:${foreign.port}/beacon");` +
                // The `Fetch` domain never pauses a WebSocket handshake, so these two must be
                // stopped by the proxy rules: neither may reach a loopback port of this host.
                `try{new WebSocket("ws://127.0.0.1:${foreign.port}/ws-probe?secret=1")}catch(e){}` +
                `try{new WebSocket("ws://localhost:${foreign.port}/ws-localhost-probe")}catch(e){}` +
                `</script></body>`,
            );
            put(
              side,
              "shot/logo.svg",
              '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>',
            );
            const published = yield* exec(side, ["site", "put", "shot", "--json"]);
            assert.strictEqual(published.code, 0, published.stderr);
            const id = String(sub(parse(published.stdout), "draft")["draftId"]);

            const run = yield* runWorker(side, token, { PRESSBED_WORKER_CHROMIUM: wrapper });
            const body = assertOk(run);
            assert.strictEqual(body["failed"], 0, run.result.stdout + run.result.stderr);
            assertClean(run);
            assert.deepStrictEqual(foreign.hits, [], "the page reached another origin");

            const draft = yield* draftOf(side.server, id);
            assert.strictEqual(draft["pipelineStatus"], "done");
            const shot = sub(sub(draft, "derivatives"), "site_shot");
            assert.strictEqual(shot["width"], 1280);
            assert.strictEqual(shot["height"], 720);
            const blocked = sub(sub(draft, "mediaMeta"), "siteShot")["blockedRequests"];
            assert.isAtLeast(Number(blocked), 2);
          }),
        ),
      120_000,
    );

    it.effect(
      "queues the pipeline again with reindex",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const token = yield* workerKey(side.server);
            const id = yield* commitFile(side.server, Buffer.from(TEXT), "text/plain", "again.txt");
            assertOk(yield* runWorker(side, token));
            assert.strictEqual((yield* draftOf(side.server, id))["pipelineStatus"], "done");

            const queued = yield* exec(side, ["reindex", id, "--json"]);
            assert.strictEqual(queued.code, 0, queued.stderr);
            assert.strictEqual(parse(queued.stdout)["ok"], true);
            const text = yield* exec(side, ["reindex", id]);
            assert.strictEqual(text.code, 0, text.stderr);
            assert.include(text.stdout, id);
            assert.notStrictEqual((yield* draftOf(side.server, id))["pipelineStatus"], "done");

            const run = yield* runWorker(side, token);
            assert.strictEqual(assertOk(run)["failed"], 0);
            assert.strictEqual((yield* draftOf(side.server, id))["pipelineStatus"], "done");
            const missing = yield* exec(side, ["reindex", "nosuchdraft0000", "--json"]);
            assert.notStrictEqual(missing.code, 0);
          }),
        ),
      120_000,
    );
  });
});

// --- Heartbeats and lost leases, against a mock Pressbed API --------------------------------------

const JOB = {
  jobId: "job0000000000001",
  draftId: "draft00000000001",
  version: 1,
  step: "transcript",
  kind: "video",
  title: "Clip",
  slug: "clip",
  filename: "clip.mp4",
  mimeType: "video/mp4",
  sha256: "0".repeat(64),
  sizeBytes: 16,
  mediaMeta: { hasAudio: true },
  transcript: null,
  autoSummary: null,
  siteUrl: null,
  sourceUrl: "/api/ingest/jobs/job0000000000001/source",
};

/** A Pressbed API that hands out one job, then none. `beat` answers the heartbeat calls. */
const fakeApi = (beat: Reply) =>
  mock((hit, hits) => {
    if (hit.url === "/api/ingest/claim") {
      const earlier = hits.filter((item) => item.url === "/api/ingest/claim").length;
      return { json: { ok: true, jobs: earlier === 1 ? [JOB] : [] } };
    }
    if (hit.url === "/api/ingest/heartbeat") return beat;
    if (hit.url === "/api/ingest/complete")
      return { json: { ok: true, pipelineStatus: "running" } };
    if (hit.url.startsWith("/api/ingest/jobs/") && hit.url.includes("/source")) {
      return { body: "sixteen bytes!!!!", type: "application/octet-stream" };
    }
    return { status: 404, json: { error: "unknown" } };
  });

const slowCommand = (dir: string, marker: string, ms: number): string => {
  const file = join(dir, "slow.mjs");
  writeFileSync(
    file,
    `import { writeFileSync } from "node:fs";\n` +
      `await new Promise((resolve) => setTimeout(resolve, ${ms}));\n` +
      `writeFileSync(${JSON.stringify(marker)}, "done");\nconsole.log("slow words");\n`,
  );
  return `${process.execPath} ${file} {input}`;
};

describe("cli worker leases", () => {
  it.layer(siteLayer, { timeout: 120_000 })("leases", (it) => {
    it.effect(
      "sends heartbeats while a slow step runs, then reports it",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const api = yield* fakeApi({ json: { ok: true, leaseSeconds: 300 } });
            const dir = yield* tempDir;
            const marker = join(dir, "done.txt");
            const run = yield* runWorker(
              side,
              "mock-key-0123456789",
              {
                PRESSBED_WORKER_HEARTBEAT_MS: "300",
                PRESSBED_WORKER_TRANSCRIBE_CMD: slowCommand(dir, marker, 1800),
                PRESSBED_WORKER_ID: "worker-under-test",
              },
              ["--base-url", `http://127.0.0.1:${api.port}`],
            );
            const body = assertOk(run);
            assert.strictEqual(body["done"], 1, run.result.stdout);
            assert.strictEqual(body["lost"], 0);
            assertClean(run);
            const beats = api.hits.filter((hit) => hit.url === "/api/ingest/heartbeat");
            assert.isAtLeast(beats.length, 3, "too few heartbeats");
            assert.strictEqual(parse(String(beats[0]?.body))["workerId"], "worker-under-test");
            assert.strictEqual(beats[0]?.headers["authorization"], "Bearer mock-key-0123456789");
            const completes = api.hits.filter((hit) => hit.url === "/api/ingest/complete");
            assert.strictEqual(completes.length, 1);
            const sent = parse(String(completes[0]?.body));
            assert.strictEqual(sent["status"], "done");
            assert.strictEqual(sent["transcript"], "slow words");
            assert.strictEqual(sent["jobId"], JOB.jobId);
            assert.isTrue(existsSync(marker));
          }),
        ),
      120_000,
    );

    it.effect(
      "drops a step and reports nothing when the lease is gone",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const side = yield* Cli;
            const api = yield* fakeApi({
              status: 409,
              json: { ok: false, code: "claimed_by_other" },
            });
            const dir = yield* tempDir;
            const marker = join(dir, "done.txt");
            mkdirSync(dir, { recursive: true });
            const run = yield* runWorker(
              side,
              "mock-key-0123456789",
              {
                PRESSBED_WORKER_HEARTBEAT_MS: "300",
                PRESSBED_WORKER_TRANSCRIBE_CMD: slowCommand(dir, marker, 4000),
              },
              ["--base-url", `http://127.0.0.1:${api.port}`],
            );
            const body = assertOk(run);
            assert.strictEqual(body["lost"], 1, run.result.stdout);
            assert.strictEqual(body["done"], 0);
            assert.isBelow(run.seconds, 3.5, "the step was not stopped");
            assert.include(run.result.stderr, "lease lost");
            assertClean(run);
            assert.deepStrictEqual(
              api.hits.filter((hit) => hit.url === "/api/ingest/complete"),
              [],
            );
            // The transcriber was stopped, so it never got to write its marker.
            yield* Effect.promise(() => new Promise<void>((resume) => setTimeout(resume, 4500)));
            assert.isFalse(existsSync(marker));
          }),
        ),
      120_000,
    );
  });
});

// --- The shot of a site that does not answer ------------------------------------------------------

/** A job for the `site_shot` step, with the served address of the site. */
const shotJob = (siteUrl: string) => ({
  ...JOB,
  step: "site_shot",
  kind: "site",
  filename: "",
  mimeType: "",
  mediaMeta: {},
  siteUrl,
});

/** A Pressbed API that hands out one `site_shot` job, then none, and records the rest. */
const shotApi = (siteUrl: string) =>
  mock((hit, hits) => {
    if (hit.url === "/api/ingest/claim") {
      const earlier = hits.filter((item) => item.url === "/api/ingest/claim").length;
      return { json: { ok: true, jobs: earlier === 1 ? [shotJob(siteUrl)] : [] } };
    }
    if (hit.url === "/api/ingest/heartbeat") return { json: { ok: true, leaseSeconds: 300 } };
    if (hit.url === "/api/ingest/complete")
      return { json: { ok: true, pipelineStatus: "running" } };
    return { status: 404, json: { error: "unknown" } };
  });

/** A port that nothing listens on: a server took it, and let it go. */
const closedPort = Effect.callback<number>((resume) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port)));
  });
});

describe("cli worker site shot of a site that does not answer", () => {
  it.layer(siteLayer, { timeout: 120_000 })("refused", (it) => {
    const shoot = (siteUrl: string) =>
      Effect.gen(function* () {
        assert.isDefined(CHROMIUM, "a Chromium must be installed to run this test");
        const side = yield* Cli;
        const api = yield* shotApi(siteUrl);
        const wrapperDir = yield* tempDir;
        const wrapper = join(wrapperDir, "chromium-wrapper.sh");
        writeFileSync(
          wrapper,
          `#!/bin/sh\nexec ${CHROMIUM ?? "chromium"} --no-sandbox --disable-crash-reporter "$@"\n`,
        );
        chmodSync(wrapper, 0o755);
        const run = yield* runWorker(
          side,
          "mock-key-0123456789",
          { PRESSBED_WORKER_CHROMIUM: wrapper },
          ["--base-url", `http://127.0.0.1:${api.port}`],
        );
        const body = assertOk(run);
        assertClean(run);
        const completes = api.hits.filter((hit) => hit.url === "/api/ingest/complete");
        assert.strictEqual(completes.length, 1, run.result.stdout);
        return {
          body,
          sent: parse(String(completes[0]?.body)),
          uploads: api.hits.filter((hit) => hit.url.startsWith("/api/ingest/derivatives/")),
        };
      });

    it.effect(
      "fails the step, and saves no shot, when the connection is refused",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const port = yield* closedPort;
            const { body, sent, uploads } = yield* shoot(`http://127.0.0.1:${port}/`);
            assert.strictEqual(sent["status"], "failed", JSON.stringify(sent));
            assert.include(String(sent["error"]), "could not be reached");
            assert.strictEqual(body["failed"], 1);
            assert.deepStrictEqual(uploads, [], "the error page was saved as the shot");
          }),
        ),
      120_000,
    );

    it.effect(
      "fails the step when the site answers with an error status",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const down = yield* mock(() => ({
              status: 502,
              body: "<h1>Bad gateway</h1>",
              type: "text/html",
            }));
            const { sent, uploads } = yield* shoot(`http://127.0.0.1:${down.port}/`);
            assert.strictEqual(sent["status"], "failed", JSON.stringify(sent));
            assert.include(String(sent["error"]), "status 502");
            assert.deepStrictEqual(uploads, []);
          }),
        ),
      120_000,
    );
  });
});
