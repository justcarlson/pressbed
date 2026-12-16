/**
 * The comment capability contracts. A server implements them, a CLI projects the same contracts
 * over HTTP, and MCP and OpenAPI read them. Nothing here touches a host.
 */
import { Schema } from "effect";
import { defineContract } from "@pressbed/capability";
import { ArtifactFailure, invoke, ref } from "@pressbed/artifact-docs/contracts";

export const AGENT_STATES = ["", "requested", "delivered", "failed"] as const;

const id = Schema.String.annotate({ description: "Comment id" });
const text = Schema.String.annotate({ description: "Message text, 1 to 10000 characters" });

const Message = Schema.Struct({
  by: Schema.String,
  text: Schema.String,
  time: Schema.String,
  agent: Schema.optionalKey(Schema.Boolean),
});

const CommentView = Schema.Struct({
  id: Schema.String,
  rev: Schema.Int,
  anchor: Schema.Unknown,
  resolved: Schema.Boolean,
  agent: Schema.Literals(AGENT_STATES),
  /** The hash chain and every signature of this thread check out. */
  verified: Schema.Boolean,
  msgs: Schema.Array(Message),
});

export const commentList = defineContract("comment_list", {
  description: "List the comment threads of an artifact, each with its integrity check.",
  annotations: { readOnly: true, idempotent: true, title: "List comments" },
  authorization: invoke("comment.list"),
  failure: ArtifactFailure,
  http: { method: "GET", path: "/a/:ref/comments" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ comments: Schema.Array(CommentView) }),
});

export const commentCreate = defineContract("comment_create", {
  description:
    "Start a comment thread. The server stamps the author and the time. `anchor` is a JSON value that says what the comment is about.",
  annotations: { title: "Create comment" },
  authorization: invoke("comment.create"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/comments" },
  input: Schema.Struct({ ref, text, anchor: Schema.optionalKey(Schema.Unknown) }),
  output: Schema.Struct({ comment: CommentView }),
});

export const commentReply = defineContract("comment_reply", {
  description:
    "Add a message to a thread. The thread's history is checked first and a message is never edited afterwards.",
  annotations: { title: "Reply to comment" },
  authorization: invoke("comment.reply"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/comments/:id/reply" },
  input: Schema.Struct({ ref, id, text }),
  output: Schema.Struct({ comment: CommentView }),
});

export const commentResolve = defineContract("comment_resolve", {
  description: "Mark a thread resolved, or open it again with `resolved: false`.",
  annotations: { idempotent: true, title: "Resolve comment" },
  authorization: invoke("comment.resolve"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/comments/:id/resolve" },
  input: Schema.Struct({ ref, id, resolved: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ comment: CommentView }),
});

export const commentSendAgent = defineContract("comment_send_agent", {
  description:
    "Ask the artifact's agent to act on a thread (`requested`, an editor), or report the outcome (`delivered` or `failed`, a node key that holds a request).",
  annotations: { title: "Send comment to agent" },
  authorization: invoke("comment.agent"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/comments/:id/agent" },
  input: Schema.Struct({
    ref,
    id,
    state: Schema.optionalKey(Schema.Literals(["requested", "delivered", "failed"])),
  }),
  output: Schema.Struct({ comment: CommentView }),
});

export const commentDelete = defineContract("comment_delete", {
  description: "Delete a whole thread. Editor only.",
  annotations: { destructive: true, idempotent: true, title: "Delete comment" },
  authorization: invoke("comment.delete"),
  failure: ArtifactFailure,
  http: { method: "DELETE", path: "/a/:ref/comments/:id" },
  input: Schema.Struct({ ref, id }),
  output: Schema.Struct({ deleted: Schema.Boolean }),
});
