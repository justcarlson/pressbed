/**
 * Black-box tests of `pressbed site put`: the bundled command runs as a real subprocess against a
 * real server with the site listener on. Each check reads the stored site back from the server.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { api, send, startServer } from "../../server/test/support/blackbox.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import { Cli, exec, isRecord, observe, put } from "./support/cli.ts";
import type { Result, RunOptions } from "./support/cli.ts";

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

const run = (args: ReadonlyArray<string>, options: RunOptions = {}) =>
  Effect.gen(function* () {
    const side = yield* Cli;
    const [result] = observe(side, yield* exec(side, args, options));
    return result;
  });

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const record = (result: Result): Readonly<Record<string, unknown>> =>
  isRecord(result.json) ? result.json : {};

const INDEX = '<!doctype html><script type="module" src="app.js"></script>';

describe("cli site put", () => {
  it.layer(siteLayer, { timeout: 180_000 })("site put", (it) => {
    it.effect("counts a folder without sending it", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        put(side, "dry/index.html", INDEX);
        put(side, "dry/app.js", "export const x = 1;\n");
        const res = yield* run(["site", "put", "dry", "--dry-run", "--json"]);
        assert.strictEqual(res.code, 0, res.stderr);
        const body = record(res);
        assert.strictEqual(body["ok"], true);
        assert.strictEqual(body["dryRun"], true);
        assert.strictEqual(body["totalFiles"], 2);
        assert.strictEqual(body["uploadFiles"], 2);
        const list = yield* api(side.server, "/api/drafts");
        assert.deepStrictEqual(list.body["drafts"], []);
      }),
    );

    it.effect("refuses a symlink escape and a secret file under --strict", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        put(side, "strict/index.html", INDEX);
        put(side, "strict/.env", "TOKEN=abc\n");
        const outside = join(yield* tempDir, "secret.txt");
        writeFileSync(outside, "outside\n");
        symlinkSync(outside, join(side.work, "strict", "leak.txt"));

        const strict = yield* run(["site", "put", "strict", "--strict", "--json"]);
        assert.strictEqual(strict.code, 2, strict.stderr);
        const body = record(strict);
        assert.strictEqual(body["ok"], false);
        assert.strictEqual(body["code"], "strict_refused");
        const skipped = JSON.stringify(body["skipped"]);
        assert.include(skipped, "symlink-escape");
        assert.include(skipped, ".env");
        // Nothing reached the server.
        const list = yield* api(side.server, "/api/drafts");
        assert.deepStrictEqual(list.body["drafts"], []);

        // Without --strict the same folder publishes, minus the skipped files.
        const loose = yield* run(["site", "put", "strict", "--json"]);
        assert.strictEqual(loose.code, 0, loose.stderr);
        assert.strictEqual(record(loose)["totalFiles"], 1);
      }),
    );

    it.effect("rejects in-folder symlinks to excluded dirs, secret files and secret text", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        put(side, "sym-secret/index.html", INDEX);
        put(side, "sym-secret/.env", "TOKEN=abc\n");
        put(side, "sym-secret/.git/config", "[core]\n\trepositoryformatversion = 0\n");
        put(side, "sym-secret/notes.txt", "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234\n");
        symlinkSync(".env", join(side.work, "sym-secret", "leak-env.bin"));
        symlinkSync(".git/config", join(side.work, "sym-secret", "leak-git.bin"));
        symlinkSync("notes.txt", join(side.work, "sym-secret", "leak-txt.bin"));

        const strict = yield* run(["site", "put", "sym-secret", "--strict", "--json"]);
        assert.strictEqual(strict.code, 2, strict.stderr);
        const skipped = JSON.stringify(record(strict)["skipped"]);
        assert.include(skipped, "leak-env.bin");
        assert.include(skipped, "leak-git.bin");
        assert.include(skipped, "leak-txt.bin");

        const loose = yield* run(["site", "put", "sym-secret", "--json"]);
        assert.strictEqual(loose.code, 0, loose.stderr);
        assert.strictEqual(record(loose)["totalFiles"], 1);
      }),
    );

    it.effect("publishes a multi-file site, serves it and dedups a second put", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>';
        const binary = Buffer.from(Array.from({ length: 400 }, (_, index) => (index * 7) % 256));
        put(side, "site/index.html", `${INDEX}<!-- full -->`);
        put(side, "site/app.js", "export const answer = 42;\n");
        put(side, "site/img/icon.svg", icon);
        put(side, "site/data/blob.bin", binary);
        const file = join(side.work, "site", "data", "extra.bin");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, binary);

        const first = yield* run(
          ["site", "put", "site", "--json", "--slug", "cli-site", "--title", "CLI site", "--draft"],
          { env: { PRESSBED_AGENT: "ci-agent-site" } },
        );
        assert.strictEqual(first.code, 0, first.stderr);
        const body = record(first);
        assert.strictEqual(body["ok"], true);
        assert.strictEqual(body["totalFiles"], 5);
        // Two paths share one blob, so four blobs go up.
        assert.strictEqual(body["uploadFiles"], 4);
        assert.strictEqual(body["dedupHits"], 1);
        const draft = isRecord(body["draft"]) ? body["draft"] : {};
        assert.strictEqual(draft["kind"], "site");
        const siteUrl = text(body["siteUrl"]);
        assert.match(siteUrl, /^http:\/\/127\.0\.0\.1:\d+\/s\/[^/]+\/$/u);

        const page = yield* send(side.server, new URL(siteUrl).pathname, {
          site: true,
          token: null,
          accept: "*/*",
        });
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.text, `${INDEX}<!-- full -->`);
        const svg = yield* send(side.server, `${new URL(siteUrl).pathname}img/icon.svg`, {
          site: true,
          token: null,
          accept: "*/*",
        });
        assert.strictEqual(svg.text, icon);

        const second = yield* run(["site", "put", "site", "--json", "--draft"]);
        assert.strictEqual(second.code, 0, second.stderr);
        assert.strictEqual(record(second)["uploadFiles"], 0);
        assert.strictEqual(record(second)["dedupHits"], 5);

        const plain = yield* run(["site", "put", "site", "--draft"]);
        assert.strictEqual(plain.code, 0, plain.stderr);
        assert.match(plain.stdout.trim(), /^http:\/\/127\.0\.0\.1:\d+\/s\/[^/]+\/$/u);
      }),
    );

    it.effect("gets a site as a ZIP, by id and by its page URL", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        put(side, "dl/index.html", INDEX);
        put(side, "dl/app.js", "export const x = 1;\n");
        const made = yield* run(["site", "put", "dl", "--json", "--slug", "dl-site", "--draft"]);
        assert.strictEqual(made.code, 0, made.stderr);
        const draft = isRecord(record(made)["draft"]) ? record(made)["draft"] : {};
        const id = text(isRecord(draft) ? draft["draftId"] : undefined);

        const byId = yield* run(["get", id, "-o", "by-id.zip", "--json"]);
        assert.strictEqual(byId.code, 0, byId.stderr);
        const saved = text(record(byId)["path"]);
        const zip = readFileSync(saved);
        assert.strictEqual(zip.subarray(0, 2).toString("latin1"), "PK");
        assert.include(zip.toString("latin1"), "index.html");
        assert.include(zip.toString("latin1"), "app.js");

        const byUrl = yield* run([
          "get",
          `http://127.0.0.1:${side.server.port}/f/dl-site`,
          "-o",
          "by-url.zip",
          "--json",
        ]);
        assert.strictEqual(byUrl.code, 0, byUrl.stderr);
        assert.strictEqual(record(byUrl)["size"], zip.length);
      }),
    );

    it.effect("fails on a missing folder and a folder with no index page", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const missing = yield* run(["site", "put", "nowhere", "--json"]);
        assert.notStrictEqual(missing.code, 0);
        put(side, "noindex/readme.txt", "hello");
        const bad = yield* run(["site", "put", "noindex", "--json"]);
        assert.notStrictEqual(bad.code, 0);
      }),
    );
  });
});
