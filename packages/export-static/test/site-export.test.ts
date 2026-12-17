import { assert, describe, it } from "@effect/vitest";
import * as zlib from "node:zlib";
import { Result } from "effect";

import { buildSiteZip, buildStaticSite, type ExportInput } from "../src/site-export.ts";
import { buildZip } from "../src/zip.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const file = (path: string, body: string) => ({ path, bytes: enc.encode(body) });

/** A small independent ZIP reader: it trusts only the central directory. */
const readZip = (bytes: Uint8Array): Map<string, string> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  assert.strictEqual(view.getUint32(end, true), 0x06054b50);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const out = new Map<string, string>();
  for (let index = 0; index < count; index += 1) {
    assert.strictEqual(view.getUint32(at, true), 0x02014b50);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const offset = view.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    assert.strictEqual(view.getUint32(offset, true), 0x04034b50);
    const start = offset + 30 + view.getUint16(offset + 26, true);
    const body = bytes.subarray(start, start + size);
    assert.strictEqual(zlib.crc32(body) >>> 0, crc, `bad CRC for ${name}`);
    out.set(name, dec.decode(body));
    at += 46 + nameLength;
  }
  return out;
};

const unwrap = <A, E>(result: Result.Result<A, E>): A => {
  assert.isTrue(
    Result.isSuccess(result),
    Result.isFailure(result) ? JSON.stringify(result.failure) : "",
  );
  return Result.isSuccess(result) ? result.success : (undefined as never);
};

const refusal = <A>(result: Result.Result<A, { readonly reason: string }>): string => {
  assert.isTrue(Result.isFailure(result), "export was accepted");
  return Result.isFailure(result) ? result.failure.reason : "";
};

const PAGE = `<!doctype html><html><head><title>Deck</title>
<base href="/c/lease-token/">
<script src="/_/rt.js"></script>
<script src="/_/shot.js"></script>
<link rel="stylesheet" href="app.css">
</head><body><p>Source: {{SOURCE}}</p><script src="app.js"></script></body></html>`;

const input: ExportInput = {
  title: "Quarterly deck",
  files: [
    file("index.html", PAGE),
    file("app.css", "body{color:#123}"),
    file("app.js", "console.log('hi')"),
    file("_comments/thread-1.json", '{"author":"reviewer@example.com","text":"secret remark"}'),
    file("_chats/session.jsonl", '{"role":"user","text":"private chat"}'),
    file("users/alice/notes.md", "alice private notes"),
    file("_snapshot/v1/index.html", "<p>raw snapshot</p>"),
    file("_/kit.css", "server kit"),
  ],
  docs: [
    { path: "notes/overview.md", body: "public overview" },
    { path: "_internal/plan.md", body: "private plan" },
    { path: "users/bob/todo.md", body: "bob's todo" },
  ],
};

describe("static site export", () => {
  it("drops comments, chats, user notes and snapshots from the file map", () => {
    const site = unwrap(buildStaticSite(input));
    const paths = site.map((entry) => entry.path);
    assert.deepStrictEqual(paths, ["_headers", "app.css", "app.js", "index.html", "reader.html"]);
  });

  it("drops any .git folder, in any letter case and depth", () => {
    const site = unwrap(
      buildStaticSite({
        ...input,
        files: [
          ...input.files,
          file(".git/config", "[core]\nfsmonitor = evil"),
          file(".GIT/hooks/pre-commit", "evil"),
          file("sub/.git/config", "evil"),
        ],
      }),
    );
    assert.deepStrictEqual(
      site.map((entry) => entry.path),
      ["_headers", "app.css", "app.js", "index.html", "reader.html"],
    );
  });

  it("drops secret files and excluded folders, in the file map and in the ZIP", () => {
    const secrets = [
      ".env",
      ".env.local",
      ".ssh/id_rsa",
      "node_modules/pkg/index.js",
      "cert.pem",
      "deep/server.key",
      "id_ed25519",
      "id_rsa.pub",
    ];
    const withSecrets: ExportInput = {
      ...input,
      files: [...input.files, ...secrets.map((path) => file(path, "TOP-SECRET-VALUE"))],
    };
    const site = unwrap(buildStaticSite(withSecrets));
    assert.deepStrictEqual(
      site.map((entry) => entry.path),
      ["_headers", "app.css", "app.js", "index.html", "reader.html"],
    );
    assert.notInclude(dec.decode(unwrap(buildSiteZip(withSecrets))), "TOP-SECRET-VALUE");
  });

  it("keeps look-alike names that are not secrets", () => {
    const site = unwrap(
      buildStaticSite({
        ...input,
        files: [...input.files, file("environment.md", "ok"), file("keyboard.js", "ok")],
      }),
    );
    const paths = site.map((entry) => entry.path);
    assert.include(paths, "environment.md");
    assert.include(paths, "keyboard.js");
  });

  it("leaves no private text anywhere in the ZIP, including the embedded data", () => {
    const zip = unwrap(buildSiteZip(input));
    const everything = dec.decode(zip);
    for (const secret of [
      "secret remark",
      "reviewer@example.com",
      "private chat",
      "alice private notes",
      "raw snapshot",
      "private plan",
      "bob's todo",
      "server kit",
    ]) {
      assert.notInclude(everything, secret);
    }
    const files = readZip(zip);
    assert.deepStrictEqual(
      [...files.keys()],
      ["_headers", "app.css", "app.js", "index.html", "reader.html"],
    );
    assert.include(files.get("reader.html") ?? "", "public overview");
  });

  it("removes rt.js, shot.js, base and {{SOURCE}} from pages and adds a meta CSP", () => {
    const page = readZip(unwrap(buildSiteZip(input))).get("index.html") ?? "";
    assert.notInclude(page, "rt.js");
    assert.notInclude(page, "shot.js");
    assert.notInclude(page, "<base");
    assert.notInclude(page, "{{SOURCE}}");
    assert.include(page, 'http-equiv="Content-Security-Policy"');
    assert.notInclude(page, "frame-ancestors");
    assert.notInclude(page, "sandbox");
    assert.include(page, '<script src="app.js"></script>');
    assert.include(page, 'href="app.css"');
  });

  it("removes injected scripts whose URL is padded with whitespace", () => {
    const padded = unwrap(
      buildSiteZip({
        ...input,
        files: [
          file(
            "index.html",
            '<!doctype html><title>t</title><script src=" /_/rt.js "></script><script src=" /_/shot.js?v=1 "></script><script src="app.js"></script><p>x</p>',
          ),
          file("app.js", "console.log('hi')"),
        ],
      }),
    );
    const page = readZip(padded).get("index.html") ?? "";
    assert.notInclude(page, "rt.js");
    assert.notInclude(page, "shot.js");
    assert.include(page, '<script src="app.js"></script>');
  });

  it("sets frame-ancestors in _headers, where a header can carry it", () => {
    const headers = readZip(unwrap(buildSiteZip(input))).get("_headers") ?? "";
    assert.include(headers, "frame-ancestors 'none'");
    assert.include(headers, "X-Content-Type-Options: nosniff");
  });

  it("escapes </script> in embedded data so a doc cannot break out", () => {
    const hostile = unwrap(
      buildSiteZip({
        title: "</script><img src=x onerror=alert(1)>",
        files: [],
        docs: [{ path: "a.md", body: "</script><script>alert(1)</script><!--" }],
      }),
    );
    const reader = readZip(hostile).get("reader.html") ?? "";
    const scripts = reader.match(/<script>/gu) ?? [];
    assert.strictEqual(scripts.length, 2);
    assert.notInclude(reader, "</script><script>alert(1)");
    assert.include(reader, "\\u003c/script>");
  });

  it("is byte for byte the same on every run, whatever the input order", () => {
    const first = unwrap(buildSiteZip(input));
    const second = unwrap(buildSiteZip({ ...input, files: [...input.files].reverse() }));
    assert.deepStrictEqual(first, second);
  });

  it("writes an index page that shows the reader when the artifact has none", () => {
    const files = readZip(
      unwrap(buildSiteZip({ title: "T", files: [file("a.png", "x")], docs: [] })),
    );
    assert.strictEqual(files.get("index.html"), files.get("reader.html"));
  });

  it("refuses absolute, climbing, backslash and NUL paths", () => {
    for (const path of ["/etc/passwd", "../x", "a/../../x", "a\\b", "a\u0000b", "a//b", ""]) {
      assert.include(
        refusal(buildStaticSite({ title: "T", files: [file(path, "x")], docs: [] })),
        "unsafe path",
      );
    }
  });

  it("refuses a repeated path and a file that uses a name the export writes", () => {
    assert.include(
      refusal(
        buildStaticSite({ title: "T", files: [file("a.txt", "1"), file("a.txt", "2")], docs: [] }),
      ),
      "duplicate",
    );
    assert.include(
      refusal(buildStaticSite({ title: "T", files: [file("_headers", "x")], docs: [] })),
      "reserved",
    );
  });
});

describe("zip writer", () => {
  it("round-trips stored entries and refuses duplicates", () => {
    const zip = unwrap(buildZip([file("a/b.txt", "hello"), file("c.txt", "")]));
    assert.deepStrictEqual(
      [...readZip(zip)],
      [
        ["a/b.txt", "hello"],
        ["c.txt", ""],
      ],
    );
    assert.include(refusal(buildZip([file("a", "1"), file("a", "2")])), "duplicate");
  });
});
