import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { dumps } from "@pressbed/ui/pyjson";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  draftContentSecurityPolicy,
  uiBundlePages,
  uploadContentHash,
  validateHtml,
  validateHtmlDetailed,
  validateUpload,
} from "../src/html-validator.ts";
import { parse5Reading } from "../src/html-parse5.ts";
import { pagePathProblem } from "../src/schemas.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

const Issue = Schema.Struct({
  level: Schema.String,
  code: Schema.String,
  count: Schema.Finite,
  line: Schema.optional(Schema.Finite),
  column: Schema.optional(Schema.Finite),
});
const Case = Schema.Struct({
  id: Schema.String,
  input: Schema.Struct({
    doc: Schema.String,
    options: Schema.optional(Schema.Struct({ maxBytes: Schema.optional(Schema.Finite) })),
  }),
  expected: Schema.Struct({
    ok: Schema.Boolean,
    issues: Schema.Array(Issue),
    codes: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    messagesSha256: Schema.String,
    title: Schema.NullOr(Schema.String),
    hasScripts: Schema.Boolean,
    bytes: Schema.Finite,
    externalImageHosts: Schema.Array(Schema.String),
    csp: Schema.String,
    upload: Schema.Struct({
      ok: Schema.Boolean,
      codes: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    }),
  }),
});
const Fixture = Schema.Struct({ version: Schema.Finite, cases: Schema.Array(Case) });
const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(Fixture));
const fixture = decodeFixture(
  readFileSync(join(REPO_ROOT, "tests/fixtures/effect_parity/html_validator.json"), "utf8"),
);

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const compareCodes = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number =>
  a.join("\u0000") < b.join("\u0000") ? -1 : a.join("\u0000") > b.join("\u0000") ? 1 : 0;

describe("html validator golden parity", () => {
  it("has the expected corpus", () => {
    assert.strictEqual(fixture.cases.length, 69);
  });

  for (const entry of fixture.cases) {
    it(entry.id, () => {
      const doc = entry.input.doc;
      const maxBytes = entry.input.options?.maxBytes;
      const result = validateHtmlDetailed(doc, maxBytes === undefined ? undefined : { maxBytes });
      assert.strictEqual(result.ok, entry.expected.ok);
      const shape = (issue: {
        level: string;
        code: string;
        count: number;
        line?: number | undefined;
        column?: number | undefined;
      }): Record<string, unknown> => ({
        level: issue.level,
        code: issue.code,
        count: issue.count,
        ...(issue.line === undefined ? {} : { line: issue.line, column: issue.column }),
      });
      assert.deepStrictEqual(result.issues.map(shape), entry.expected.issues.map(shape));
      assert.deepStrictEqual(
        result.issues.map((issue) => [issue.level, issue.code]),
        entry.expected.codes.map((code) => [...code]),
      );
      assert.strictEqual(
        sha256(dumps(result.issues.map((issue) => issue.message))),
        entry.expected.messagesSha256,
      );
      assert.strictEqual(result.title, entry.expected.title);
      assert.strictEqual(result.hasScripts, entry.expected.hasScripts);
      assert.strictEqual(result.bytes, entry.expected.bytes);
      assert.deepStrictEqual(
        [...result.externalImageHosts],
        [...entry.expected.externalImageHosts],
      );
      assert.strictEqual(draftContentSecurityPolicy(result.hasScripts), entry.expected.csp);

      const pages = uiBundlePages([{ path: "index.html", html: doc }]);
      const upload = validateUpload(pages, { pagePathProblem });
      assert.strictEqual(upload.ok, entry.expected.upload.ok);
      const codes = [...new Set(upload.issues.map((issue) => `${issue.level}\u0000${issue.code}`))]
        .map((key) => key.split("\u0000"))
        .sort(compareCodes);
      assert.deepStrictEqual(
        codes,
        entry.expected.upload.codes.map((code) => [...code]),
      );
    });
  }
});

describe("validator helpers", () => {
  it("rejects empty and invalid input", () => {
    assert.isFalse(validateHtmlDetailed("   ").ok);
    assert.isFalse(validateHtmlDetailed(42).ok);
    assert.strictEqual(validateHtmlDetailed("\ud800x").issues[0]?.code, "invalid-unicode");
  });

  it("returns sorted unique messages from validateHtml", () => {
    const [ok, errors, warnings] = validateHtml("<script src=x></script>");
    assert.isFalse(ok);
    assert.isAbove(errors.length, 0);
    assert.deepStrictEqual([...warnings], [...warnings].sort());
  });

  it("hashes one page by its own digest and many by a manifest", () => {
    const one = uploadContentHash([{ path: "index.html", html: "<p>a</p>" }]);
    assert.strictEqual(one, sha256("<p>a</p>"));
    const two = uploadContentHash([
      { path: "b.html", html: "b" },
      { path: "index.html", html: "a" },
    ]);
    assert.strictEqual(
      two,
      sha256([`b.html\u0000${sha256("b")}`, `index.html\u0000${sha256("a")}`].join("\n")),
    );
  });

  it("needs an index page and refuses duplicate paths", () => {
    const missing = validateUpload([{ path: "a.html", html: "<p>x</p>" }], { pagePathProblem });
    assert.isTrue(missing.issues.some((issue) => issue.code === "missing-index"));
    const twice = validateUpload(
      [
        { path: "index.html", html: "<p>x</p>" },
        { path: "INDEX.html", html: "<p>y</p>" },
      ],
      { pagePathProblem },
    );
    assert.isTrue(twice.issues.some((issue) => issue.code === "page-path"));
  });
});

describe("parse5 reading", () => {
  const codes = (doc: string): ReadonlyArray<string> =>
    parse5Reading(doc).map((issue) => issue.code);

  it("finds a duplicate security attribute by its tokenizer error", () => {
    assert.include(codes('<a href="/ok" HREF="javascript:alert(1)">x</a>'), "duplicate-attr");
    assert.notInclude(codes('<p onclick="a()" onclick="b()">x</p>'), "duplicate-attr");
  });

  it("reads inside noscript and template content", () => {
    assert.include(codes("<noscript><iframe src=x></iframe></noscript>"), "blocked-tag");
    assert.include(codes('<template><a href="javascript:x">y</a></template>'), "unsafe-url");
  });

  it("finds unsafe CSS in style text and attributes", () => {
    assert.include(codes("<style>a{background:url(javascript:x)}</style>"), "unsafe-css");
    assert.include(codes('<p style="background:url(javascript:x)">x</p>'), "unsafe-css");
    assert.deepStrictEqual(codes("<p>fine</p>"), []);
  });
});

describe("parse5 pass", () => {
  it("keeps a prefixed attribute apart from a plain one of the same name", () => {
    const codes = parse5Reading(
      '<svg><a xlink:href="javascript:alert(1)" href="https://ok.test">x</a></svg>',
    ).map((issue) => issue.code);
    assert.include(codes, "unsafe-url");
  });
});

describe("wide pages", { timeout: 30_000 }, () => {
  it("reads 130000 sibling elements without overflowing the stack", () => {
    const page = `<!doctype html><html><body>${"<br>".repeat(130_000)}</body></html>`;
    assert.deepStrictEqual(parse5Reading(page), []);
    const [ok] = validateHtml(page, true);
    assert.isTrue(ok);
  });

  it("collects many script sources without overflowing the stack", () => {
    const page = `<!doctype html><html><body>${'<script src="https://x.test/a.js"></script>'.repeat(20_000)}</body></html>`;
    assert.doesNotThrow(() => validateHtmlDetailed(page, { maxBytes: 4_000_000, parse5: true }));
  });
});
