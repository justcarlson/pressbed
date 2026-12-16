/**
 * The editors cartridge. It serves no capability and owns no table or row: an editor keeps its
 * data in the artifact's own files. The cartridge is the unit that can be removed, and its
 * `destroy` hook is a no-op, so removing it leaves the schema and every artifact as they are.
 */
import { Effect } from "effect";

import { defineCartridge } from "@pressbed/capability";
import type { Disposition } from "@pressbed/capability";

export const editorsCartridge = (disposition: Disposition) =>
  defineCartridge({
    id: "editors",
    name: "Artifact editors",
    capabilities: [],
    disposition,
    destroy: () => Effect.void,
  });
