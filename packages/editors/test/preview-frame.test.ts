// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";

import {
  makeDomPreviewHost,
  makePreviewScheduler,
  makePreviewPool,
  previewFrameAttrs,
} from "../src/preview/index.ts";

const attrsOf = (frame: Element): Record<string, string> =>
  Object.fromEntries(Array.from(frame.attributes, (attr) => [attr.name, attr.value]));

const tick = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    }),
);

describe("previewFrameAttrs", () => {
  it("accepts a same-origin /s/ path and refuses every other address", () => {
    assert.isTrue(Option.isSome(previewFrameAttrs("/s/abc123/")));
    for (const bad of [
      "https://example.com/s/x/",
      "//example.com/s/x/",
      "/s//example.com/",
      "/s/../admin",
      "/s/./x",
      "/f/abc",
      "s/abc",
      "about:blank",
      "javascript:alert(1)",
      "/s/x\\y",
      "/s/x?y=1",
      "",
    ]) {
      assert.isTrue(Option.isNone(previewFrameAttrs(bad)), bad);
    }
  });
});

describe("DomPreviewHost", () => {
  const setup = Effect.sync(() => {
    document.body.innerHTML = '<input id="search"><div id="card-1"></div><div id="card-2"></div>';
    const loads: Array<string> = [];
    const host = makeDomPreviewHost(document, {
      container: (cardId) => document.getElementById(cardId.replace("c", "card-")),
      onLoad: (cardId) => loads.push(cardId),
      onSteal: () => undefined,
    });
    return { host, loads };
  });

  it.effect("makes each frame with the sandbox, no focus and no referrer, and nothing else", () =>
    Effect.gen(function* () {
      const { host } = yield* setup;
      yield* host.mount({ cardId: "c1", url: "/s/abc/" });
      const frames = document.querySelectorAll("iframe");
      assert.strictEqual(frames.length, 1);
      const attrs = attrsOf(frames[0] as Element);
      assert.deepStrictEqual(attrs, {
        sandbox: "allow-scripts",
        tabindex: "-1",
        loading: "lazy",
        inert: "",
        allow: "",
        referrerpolicy: "no-referrer",
        "aria-hidden": "true",
        src: "/s/abc/",
      });
      assert.notInclude(attrs["sandbox"] ?? "", "allow-same-origin");
    }),
  );

  it.effect("makes no frame for a bad address and sets a released frame to about:blank first", () =>
    Effect.gen(function* () {
      const { host } = yield* setup;
      yield* host.mount({ cardId: "c1", url: "https://evil.example/" });
      assert.strictEqual(document.querySelectorAll("iframe").length, 0);

      yield* host.mount({ cardId: "c2", url: "/s/two/" });
      const frame = document.querySelector("iframe") as HTMLIFrameElement;
      const sources: Array<string | null> = [];
      const original = frame.setAttribute.bind(frame);
      frame.setAttribute = (name: string, value: string) => {
        if (name === "src") {
          sources.push(value);
        }
        original(name, value);
      };
      yield* host.blank("c2");
      assert.deepStrictEqual(sources, ["about:blank"]);
      assert.strictEqual(document.querySelectorAll("iframe").length, 0);
      assert.strictEqual(host.frameCount(), 0);
    }),
  );

  it.effect("gives the focus back to the page element that had it", () =>
    Effect.gen(function* () {
      const { host } = yield* setup;
      const search = document.getElementById("search") as HTMLInputElement;
      search.focus();
      yield* host.mount({ cardId: "c1", url: "/s/abc/" });
      (document.querySelector("iframe") as HTMLIFrameElement).focus();
      search.blur();
      yield* host.restoreFocus("c1");
      assert.strictEqual(document.activeElement, search);
    }),
  );

  it.effect("holds no frame in the page while the live flag is off", () =>
    Effect.gen(function* () {
      const { host } = yield* setup;
      const pool = yield* makePreviewPool();
      const scheduler = yield* makePreviewScheduler(pool, host);
      yield* scheduler.show({ cardId: "c1", url: "/s/one/" });
      yield* scheduler.show({ cardId: "c2", url: "/s/two/" });
      yield* tick;
      assert.strictEqual(document.querySelectorAll("iframe").length, 0);
      yield* scheduler.setEnabled(true);
      yield* tick;
      assert.strictEqual(document.querySelectorAll("iframe").length, 2);
      yield* scheduler.setEnabled(false);
      yield* tick;
      assert.strictEqual(document.querySelectorAll("iframe").length, 0);
    }).pipe(Effect.scoped),
  );
});
