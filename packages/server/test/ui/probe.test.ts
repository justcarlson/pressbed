// @vitest-environment happy-dom
// @vitest-environment-options {"url": "https://control.example.com/f/clip"}
/**
 * The live `probe`. On the control origin the answer is readable, so an error status is down. A site
 * on another origin sends no CORS headers: its answer is opaque, and any answer counts as up.
 */
import { assert, afterEach, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { Browser } from "../../src/ui/browser.ts";

const real = globalThis.fetch;

const SITE = "https://sites.example.com/s/token/";
const SAME_ORIGIN = "https://control.example.com/s/token/";

/** What the browser hands back for a `no-cors` request to another origin. */
const opaque = (): Response => ({ type: "opaque", status: 0, ok: false, body: null }) as never;

const probeWith = (answer: () => Promise<Response>, url: string = SITE) => {
  const modes: Array<string | undefined> = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    modes.push(init?.mode);
    return answer();
  }) as typeof fetch;
  return Effect.flatMap(Browser, (browser) => browser.probe(url)).pipe(
    Effect.provide(Browser.live("")),
    Effect.map((up) => ({ up, modes })),
  );
};

describe("the site probe", () => {
  afterEach(() => {
    globalThis.fetch = real;
  });

  it.effect("is up when the site answers with a success status", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(async () => new Response("<h1>Hi</h1>", { status: 200 }));
      assert.isTrue(result.up);
    }),
  );

  it.effect("is down when a readable answer is a 502, even though something answered", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(async () => new Response("Bad gateway", { status: 502 }));
      assert.isFalse(result.up);
    }),
  );

  it.effect("is down when the site answers 404", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(async () => new Response("none", { status: 404 }));
      assert.isFalse(result.up);
    }),
  );

  it.effect("is down on this origin when a 502 comes back", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(
        async () => new Response("Bad gateway", { status: 502 }),
        SAME_ORIGIN,
      );
      assert.isFalse(result.up);
      assert.deepStrictEqual(result.modes, ["cors"]);
    }),
  );

  it.effect("is up when a site on another origin answers with an opaque 200", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(async () => opaque());
      assert.isTrue(result.up);
      assert.deepStrictEqual(result.modes, ["no-cors"]);
    }),
  );

  it.effect("is down when a site on another origin refuses the connection", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(() => Effect.runPromise(Effect.fail("Failed to fetch")));
      assert.isFalse(result.up);
      assert.deepStrictEqual(result.modes, ["no-cors"]);
    }),
  );

  it.effect("is down when the connection is refused on this origin", () =>
    Effect.gen(function* () {
      const result = yield* probeWith(
        () => Effect.runPromise(Effect.fail("Failed to fetch")),
        SAME_ORIGIN,
      );
      assert.isFalse(result.up);
    }),
  );
});
