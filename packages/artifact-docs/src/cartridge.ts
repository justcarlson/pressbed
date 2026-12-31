/** The artifact-docs cartridge: its capabilities and its row-only destroy hook. */
import { Effect } from "effect";

import { defineCartridge, implement } from "@pressbed/capability";
import type { Disposition } from "@pressbed/capability";

import * as artifacts from "./artifacts.ts";
import * as contracts from "./contracts.ts";
import * as docs from "./docs.ts";
import { SNAPSHOT_PREFIX } from "./files.ts";
import { promptCapabilities } from "./prompts.ts";
import * as versions from "./versions.ts";

export const artifactCapabilities = [
  implement(contracts.artifactCreate, artifacts.artifactCreate),
  implement(contracts.artifactList, artifacts.artifactList),
  implement(contracts.artifactGet, artifacts.artifactGet),
  implement(contracts.artifactUpdate, artifacts.artifactUpdate),
  implement(contracts.artifactDelete, artifacts.artifactDelete),
  implement(contracts.artifactVersions, versions.artifactVersions),
  implement(contracts.artifactCommit, versions.commitVersion),
  implement(contracts.artifactReadFile, versions.readFile),
  implement(contracts.artifactDocGet, docs.docGet),
  implement(contracts.artifactDocList, docs.docList),
  implement(contracts.artifactDocPut, docs.docPut),
  implement(contracts.artifactDocPatch, docs.docPatch),
  implement(contracts.artifactDocDelete, docs.docDelete),
  implement(contracts.artifactCheckpoint, versions.checkpoint),
  ...promptCapabilities,
] as const;

/**
 * `destroyed` deletes this cartridge's rows and snapshot files. It never drops a table, so the
 * schema version stays as it is.
 */
export const artifactDocsCartridge = (disposition: Disposition) =>
  defineCartridge({
    id: "artifact-docs",
    name: "Artifact documents",
    capabilities: artifactCapabilities,
    disposition,
    destroy: (purge) =>
      Effect.gen(function* destroy() {
        yield* purge.deleteByPrefix("artifact_docs", "draft_id", "");
        yield* purge.deleteByPrefix("artifact_search", "draft_id", "");
        yield* purge.deleteByPrefix("artifact_events", "draft_id", "");
        yield* purge.deleteByPrefix("draft_assets", "rel_path", SNAPSHOT_PREFIX);
        yield* purge.deleteByPrefix("artifact_state", "draft_id", "");
      }),
  });
