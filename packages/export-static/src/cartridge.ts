/**
 * The export-static cartridge: its one capability (offered on the command line only) and a
 * destroy hook that has nothing to delete. Exports are built on demand and the cartridge owns no
 * table, so the schema version stays as it is.
 */
import { Effect } from "effect";
import { defineCartridge } from "@pressbed/capability";
import type { Disposition } from "@pressbed/capability";

import { exportSiteGithubCapability } from "./site-github.ts";

export const exportStaticCapabilities = [exportSiteGithubCapability] as const;

export const exportStaticCartridge = (disposition: Disposition) =>
  defineCartridge({
    id: "export-static",
    name: "Static exports",
    capabilities: exportStaticCapabilities,
    disposition,
    destroy: () => Effect.void,
  });
