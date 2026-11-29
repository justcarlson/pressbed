import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  mixerCss,
  mixerHtml,
  renderGallery,
  sourceHtml,
  wireframesHtml,
} from "../../src/web/gallery.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const ORACLE = join(import.meta.dirname, "py_gallery_oracle.py");
const PYTHON =
  process.env["PRESSBED_PYTHON"] ??
  join(homedir(), "projects", "taildoc", ".venv", "bin", "python");

const Oracle = Schema.Record(Schema.String, Schema.String);
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Oracle));

const expected = decode(
  execFileSync(PYTHON, [ORACLE, REPO_ROOT], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }),
);

const same = (actual: string, key: string): void => {
  assert.strictEqual(actual, expected[key]);
};

describe("gallery matches Python", () => {
  it.effect("renders the bundled page", () =>
    Effect.sync(() => {
      same(renderGallery(""), "render");
      same(renderGallery("https://x.example/base"), "renderBase");
      same(renderGallery(""), "render");
    }),
  );
  it.effect("builds the source page", () =>
    Effect.sync(() => {
      same(sourceHtml(), "source");
      same(sourceHtml("https://x.example/base/"), "sourceBase");
    }),
  );
  it.effect("builds the mixer and wireframe parts", () =>
    Effect.sync(() => {
      same(mixerCss(), "mixerCss");
      same(mixerHtml(), "mixerHtml");
      same(wireframesHtml(), "wireframes");
    }),
  );
});
