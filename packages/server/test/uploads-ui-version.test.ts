import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, send, Server, serverLayer } from "./support/blackbox.ts";

describe("upload UI bundle version preservation", () => {
  it.layer(serverLayer())("preserves pre-bundled pages stamped with a newer UI version", (it) => {
    it.effect('keeps newer <style id="tp-ui"> intact instead of downgrading on upload', () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const sentinel = "/*future-v99-sentinel*/:root{--viz-future:1}";
        const doc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="pressbed-ui" content="1 index report"><title>Future UI</title><style id="tp-ui" data-tailplan-ui="99.0.0">${sentinel}</style></head><body><main><p>Preserved</p></main></body></html>`;
        const res = yield* api(server, "/api/uploads", { json: { html: doc } });
        assert.strictEqual(res.status, 201);
        const draftId = res.body["draftId"];
        const raw = yield* send(server, `/d/${draftId}/raw`, {
          accept: "text/html",
          token: null,
        });
        assert.strictEqual(raw.status, 200);
        assert.include(raw.text, "future-v99-sentinel");
        assert.include(raw.text, 'data-tailplan-ui="99.0.0"');
      }),
    );
  });
});
