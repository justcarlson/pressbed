// @vitest-environment happy-dom
/** The live `probe`: a site that answers with an error status is down, however it answers. */
import { assert, afterEach, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { Browser } from "../../src/ui/browser.ts";

const real = globalThis.fetch;

const probeWith = (answer: () => Promise<Response>) => {
  globalThis.fetch = (async () => answer()) as typeof fetch;
  return Effect.flatMap(Browser, (browser) =>
    browser.probe("https://sites.example.com/s/token/"),
  ).pipe(Effect.provide(Browser.live("")));
};

describe("the site probe", () => {
  afterEach(() => {
    globalThis.fetch = real;
  });

  it.effect("is up when the site answers with a success status", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* probeWith(async () => new Response("<h1>Hi</h1>", { status: 200 })));
    }),
  );

  it.effect("is down when a proxy answers 502, even though something answered", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* probeWith(async () => new Response("Bad gateway", { status: 502 })));
    }),
  );

  it.effect("is down when the site answers 404", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* probeWith(async () => new Response("none", { status: 404 })));
    }),
  );

  it.effect("is down when the connection is refused", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* probeWith(() => Effect.runPromise(Effect.fail("Failed to fetch"))));
    }),
  );
});
