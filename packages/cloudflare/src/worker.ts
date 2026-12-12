/**
 * The Worker entry. One Durable Object (`PressbedDO`) holds the whole instance: its SQLite is the
 * metadata store and the object store for pages. The Worker only forwards requests to it.
 *
 * Build with `pnpm --filter @pressbed/cloudflare build`; run with `wrangler dev` or deploy with
 * `wrangler deploy`. `wrangler.jsonc` lists the Durable Object binding and its migration.
 */
import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env } from "./env.ts";
import { instanceStub } from "./instance-stub.ts";
import { startApp } from "./runtime.ts";
import type { App } from "./runtime.ts";

export class PressbedDO {
  readonly #app: Promise<App>;

  constructor(state: DurableObjectState, env: Env) {
    // Nothing is served until the store is open and the schema is current.
    this.#app = state.blockConcurrencyWhile(() => startApp(state.storage, env));
  }

  async fetch(request: Request): Promise<Response> {
    return (await this.#app).fetch(request);
  }
}

export default {
  fetch: (request: Request, env: Env): Promise<Response> => instanceStub(env).fetch(request),
};
