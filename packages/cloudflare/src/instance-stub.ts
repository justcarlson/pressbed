import type { Env } from "./env.ts";

/** The Durable Object name of the one instance. Kept out of `worker.ts`: workerd reads every export there as an entrypoint. */
const INSTANCE = "pressbed";

/** The only place that turns the instance name into a Durable Object stub. */
export const instanceStub = (env: Env) => env.PRESSBED.get(env.PRESSBED.idFromName(INSTANCE));
