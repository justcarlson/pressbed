/**
 * Black-box test of `pressbed artifact export` and `site-github`: the bundled command runs as a
 * real subprocess against a real server. The export is the server's scrubbed archive; the checks
 * read the saved file back.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readZip } from "@pressbed/export-static/zip";
import { cliLayer, Cli, exec, isRecord, observe } from "./support/cli.ts";

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};

const run = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const side = yield* Cli;
    return { side, out: yield* exec(side, args) };
  });

const makeArtifact = Effect.gen(function* () {
  const created = yield* run(["artifact", "create", "--title", "Notes", "--json"]);
  assert.strictEqual(created.out.code, 0, created.out.stderr);
  const data = record(record(observe(created.side, created.out)[0]?.json)["data"]);
  const ref = String(record(data["artifact"])["id"]);
  const committed = yield* run([
    "artifact",
    "commit",
    ref,
    "--files",
    '{"index.html":"<!doctype html><title>Notes</title><h1>Hello export</h1>"}',
    "--json",
  ]);
  assert.strictEqual(committed.out.code, 0, committed.out.stderr + committed.out.stdout);
  return ref;
});

describe("cli artifact export", () => {
  it.layer(cliLayer, { timeout: 180_000 })("export", (it) => {
    it.effect("saves a zip and a postplan page, and refuses a pdf", () =>
      Effect.gen(function* () {
        const ref = yield* makeArtifact;

        const zip = yield* run(["artifact", "export", ref, "--out", "site.zip", "--json"]);
        assert.strictEqual(zip.out.code, 0, zip.out.stderr + zip.out.stdout);
        const files = readZip(readFileSync(join(zip.side.work, "site.zip")));
        if (Result.isFailure(files)) return assert.fail(files.failure.reason);
        const paths = files.success.map((file) => file.path);
        assert.include(paths, "index.html");
        assert.include(paths, "reader.html");
        assert.isFalse(paths.some((path) => /^(_comments|_chats|_snapshot|users)\//u.test(path)));

        const page = yield* run(["artifact", "export", ref, "--target", "postplan"]);
        assert.strictEqual(page.out.code, 0, page.out.stderr + page.out.stdout);
        const html = readFileSync(join(page.side.work, `${ref}.html`), "utf8");
        assert.include(html, "Hello export");

        const pdf = yield* run(["artifact", "export", ref, "--target", "pdf"]);
        assert.strictEqual(pdf.out.code, 2, pdf.out.stdout);
        assert.include(pdf.out.stderr, "browser");
        assert.isFalse(existsSync(join(pdf.side.work, `${ref}.pdf`)));
      }),
    );

    it.effect("holds a postplan page to the public scan before it writes a byte", () =>
      Effect.gen(function* () {
        const ref = yield* makeArtifact;
        const put = yield* run([
          "artifact",
          "doc-put",
          ref,
          "notes/host",
          "--data",
          '{"note":"see https://example-host.tail1234.ts.net/doc"}',
        ]);
        assert.strictEqual(put.out.code, 0, put.out.stderr + put.out.stdout);

        const blocked = yield* run(["artifact", "export", ref, "--target", "postplan"]);
        assert.strictEqual(blocked.out.code, 1, blocked.out.stdout);
        assert.include(blocked.out.stderr, "scanner blocked");
        assert.isFalse(existsSync(join(blocked.side.work, `${ref}.html`)));
      }),
    );

    it.effect("writes nothing for an artifact the server does not have", () =>
      Effect.gen(function* () {
        const missing = yield* run(["artifact", "export", "no-such-artifact"]);
        assert.strictEqual(missing.out.code, 1, missing.out.stdout);
        assert.isFalse(existsSync(join(missing.side.work, "no-such-artifact.zip")));
      }),
    );
  });

  it.layer(cliLayer, { timeout: 180_000 })("site-github", (it) => {
    it.effect("needs --yes before it does anything", () =>
      Effect.gen(function* () {
        const ref = yield* makeArtifact;
        const asked = yield* run(["artifact", "site-github", ref, "--repo", "owner/name"]);
        assert.notStrictEqual(asked.out.code, 0, asked.out.stdout);
        assert.include(asked.out.stderr, "ApprovalDenied");
      }),
    );

    it.effect("refuses a repository name that is not owner/name", () =>
      Effect.gen(function* () {
        const ref = yield* makeArtifact;
        const bad = yield* run([
          "artifact",
          "site-github",
          ref,
          "--repo",
          "not a repo",
          "--yes",
          "--json",
        ]);
        assert.notStrictEqual(bad.out.code, 0, bad.out.stdout);
        assert.include(bad.out.stdout + bad.out.stderr, "owner/name");
      }),
    );
  });
});
