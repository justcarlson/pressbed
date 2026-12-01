import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  mixerCss,
  mixerHtml,
  renderGallery,
  sourceHtml,
  wireframesHtml,
} from "../../src/web/gallery.ts";

// SHA-256 and length of what the retired Python `tailplan_web.ui_gallery` rendered, recorded at tag
// `pre-prune-2026-12`. The pages are 150-370 KB each, so the fixture keeps the hash.
const Frozen = Schema.Record(
  Schema.String,
  Schema.Struct({ sha256: Schema.String, length: Schema.Finite }),
);
const expected = Schema.decodeUnknownSync(Schema.fromJsonString(Frozen))(
  readFileSync(join(import.meta.dirname, "..", "fixtures", "gallery.json"), "utf8"),
);

const same = (actual: string, key: string): void => {
  const frozen = expected[key];
  assert.isDefined(frozen, key);
  assert.strictEqual(actual.length, frozen?.length, `${key} length`);
  assert.strictEqual(createHash("sha256").update(actual).digest("hex"), frozen?.sha256, key);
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
