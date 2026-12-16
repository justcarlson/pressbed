/** The realtime cartridge: it serves routes rather than tools, and its destroy hook only purges rows. */
import { Effect } from "effect";

import { defineCartridge } from "@pressbed/capability";
import type { Disposition } from "@pressbed/capability";

/**
 * `destroyed` deletes the event log, the log's meta rows and the machine rows. It never drops a
 * table, so the schema version stays as it is.
 */
export const realtimeCartridge = (disposition: Disposition) =>
  defineCartridge({
    id: "realtime",
    name: "Realtime events",
    capabilities: [],
    disposition,
    destroy: (purge) =>
      Effect.gen(function* destroy() {
        yield* purge.deleteByPrefix("artifact_events", "draft_id", "");
        yield* purge.deleteByPrefix("artifact_meta", "key", "");
        yield* purge.deleteByPrefix("agent_machines", "account_id", "");
      }),
  });
