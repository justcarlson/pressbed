/** The comments cartridge: its capabilities and its row-only destroy hook. */
import { Effect } from "effect";

import { defineCartridge, implement } from "@pressbed/capability";
import type { Disposition } from "@pressbed/capability";

import * as handlers from "./comments.ts";
import * as contracts from "./contracts.ts";

export const commentCapabilities = [
  implement(contracts.commentList, handlers.commentList),
  implement(contracts.commentCreate, handlers.commentCreate),
  implement(contracts.commentReply, handlers.commentReply),
  implement(contracts.commentResolve, handlers.commentResolve),
  implement(contracts.commentSendAgent, handlers.commentSendAgent),
  implement(contracts.commentDelete, handlers.commentDelete),
] as const;

/**
 * `destroyed` deletes the comment rows only. It never drops a table, so the schema version stays
 * as it is.
 */
export const commentsCartridge = (disposition: Disposition) =>
  defineCartridge({
    id: "comments",
    name: "Artifact comments",
    capabilities: commentCapabilities,
    disposition,
    destroy: (purge) =>
      Effect.gen(function* destroy() {
        yield* purge.deleteByPrefix("artifact_docs", "path", handlers.COMMENT_PREFIX);
      }),
  });
