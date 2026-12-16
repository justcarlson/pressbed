/** The agent-chat cartridge: its capabilities and its row-only destroy hook. */
import { Effect } from "effect";

import { defineCartridge, implement } from "@pressbed/capability";
import type { Disposition } from "@pressbed/capability";

import * as handlers from "./chats.ts";
import * as contracts from "./contracts.ts";

export const chatCapabilities = [
  implement(contracts.chatList, handlers.chatList),
  implement(contracts.chatGet, handlers.chatGet),
  implement(contracts.chatCreate, handlers.chatCreate),
  implement(contracts.chatReply, handlers.chatReply),
  implement(contracts.chatRetry, handlers.chatRetry),
] as const;

/** `destroyed` deletes the chat rows only. It never drops a table. */
export const agentChatCartridge = (disposition: Disposition) =>
  defineCartridge({
    id: "agent-chat",
    name: "Agent chat",
    capabilities: chatCapabilities,
    disposition,
    destroy: (purge) =>
      Effect.gen(function* destroy() {
        yield* purge.deleteByPrefix("artifact_docs", "path", handlers.CHAT_PREFIX);
      }),
  });
