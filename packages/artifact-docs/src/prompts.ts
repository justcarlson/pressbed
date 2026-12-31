/** A prompt is a shared document in a versioned artifact. Only editors can change its template. */
import { Clock, Effect, Option, Schema } from "effect";
import { defineContract, implement } from "@pressbed/capability";
import { invalid, requireRole, utf8Size } from "./access.ts";
import { Failure, invoke } from "./contracts.ts";
import { checkIfMatch, MAX_DOC_BYTES, readDocRow, readState, storeRow } from "./docs.ts";
import { ArtifactConflict, ArtifactLimit, ArtifactNotFound } from "./errors.ts";
import { ArtifactHost } from "./ports.ts";
import type { Access, PromptChange, Sql } from "./ports.ts";
import { decodePrompt, PromptStatus, VariableList } from "./prompt-schema.ts";
import type { PromptDocument } from "./prompt-schema.ts";
import { checkpointFiles } from "./versions.ts";

const draftId = Schema.NonEmptyString.annotate({ description: "Prompt ID from list_prompts." });
const body = Schema.String.annotate({
  description: "User message template with {{variable}} placeholders.",
});
const whenToUse = Schema.String.annotate({ description: "When to select this prompt." });
const extras = {
  title: Schema.optionalKey(Schema.String).annotate({
    description: "Display title for this prompt.",
  }),
  tags: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Replace the owner's search tags.",
  }),
  status: Schema.optionalKey(PromptStatus),
  source: Schema.optionalKey(Schema.String).annotate({ description: "Origin of the template." }),
  variables: Schema.optionalKey(VariableList),
  outcomeNotes: Schema.optionalKey(Schema.String).annotate({
    description: "Observations from previous uses.",
  }),
  ifMatch: Schema.optionalKey(Schema.Int).annotate({
    description: "Required document revision. Zero requires a new document.",
  }),
};
const summary = {
  draftId: Schema.String,
  title: Schema.String,
  version: Schema.Int,
  rev: Schema.Int,
  tags: Schema.Array(Schema.String),
  whenToUse: Schema.String,
  status: PromptStatus,
  variables: VariableList,
};
const Prompt = Schema.Struct({
  ...summary,
  body: Schema.String,
  source: Schema.optionalKey(Schema.String),
  outcomeNotes: Schema.optionalKey(Schema.String),
});
const Page = Schema.Struct({
  cursor: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: "Opaque nextCursor from the previous result.",
  }),
});
const ListInput = Schema.Struct({
  ...Page.fields,
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Words to match in the title, tags, usage or template.",
  }),
  status: Schema.optionalKey(PromptStatus),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ).annotate({ description: "Maximum results to return, from 1 to 100. Defaults to 50." }),
});
const Upsert = Schema.Struct({
  draftId: Schema.optionalKey(draftId),
  body,
  whenToUse,
  ...extras,
  visibility: Schema.optionalKey(
    Schema.Literals(["private", "workspace", "authenticated"]),
  ).annotate({
    description: "Initial access level. Defaults to private and cannot change on update.",
  }),
});
const Patch = Schema.Struct({
  draftId,
  body: Schema.optionalKey(body),
  whenToUse: Schema.optionalKey(whenToUse),
  ...extras,
});
const promptAccess = Effect.fn("prompt.access")(function* (
  id: string,
  role: "view" | "edit" | "owner",
) {
  const access = yield* requireRole(id, role);
  if (access.artifact.type !== "prompt")
    return yield* new ArtifactNotFound({ message: "Prompt not found." });
  return access;
});
const load = Effect.fn("prompt.load")(function* (access: Access) {
  const { sql } = yield* ArtifactHost;
  const { artifact } = access;
  const row = yield* readDocRow(sql, artifact.id, "prompt");
  if (row === undefined) return undefined;
  const value = decodePrompt(row.body);
  if (Option.isNone(value)) return undefined;
  const doc = value.value;
  const tags = access.owner
    ? yield* sql.all<{ readonly tag: string }>(
        "SELECT tag FROM draft_tags WHERE draft_id=? ORDER BY tag",
        [artifact.id],
      )
    : [];
  return {
    draftId: artifact.id,
    title: artifact.title,
    version: artifact.head,
    rev: row.rev,
    tags: tags.map((t) => t.tag),
    body: doc.body,
    whenToUse: doc.when_to_use,
    variables: doc.variables,
    status: doc.status,
    ...(doc.source === undefined ? {} : { source: doc.source }),
    ...(doc.outcome_notes === undefined ? {} : { outcomeNotes: doc.outcome_notes }),
  };
});

const getPrompt = Effect.fn("prompt.get")(function* (input: { readonly draftId: string }) {
  const prompt = yield* load(yield* promptAccess(input.draftId, "view"));
  if (prompt === undefined) return yield* new ArtifactNotFound({ message: "Prompt not found." });
  return prompt;
});

const listPrompts = Effect.fn("prompt.list")(function* (input: typeof ListInput.Type) {
  const host = yield* ArtifactHost;
  const visible = (yield* host.visible)
    .filter((a) => a.artifact.type === "prompt" && a.artifact.id > (input.cursor ?? ""))
    .sort((a, b) => (a.artifact.id < b.artifact.id ? -1 : 1));
  const query = input.query?.trim() ?? "";
  const words =
    query
      .slice(0, 512)
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 12) ?? [];
  // Only the owner can match a private tag. Match the whole query against one row.
  const matches = new Set<string>();
  if (words.length > 0) {
    const rows = yield* host.sql.all<{ readonly draft_id: string }>(
      `SELECT s.draft_id FROM artifact_search s JOIN drafts d ON d.draft_id=s.draft_id
       WHERE artifact_search MATCH ? AND d.artifact_type='prompt'
       AND s.path=CASE WHEN d.account_id=? THEN 'prompt' ELSE 'prompt#shared' END`,
      [words.map((word) => `"${word}"*`).join(" "), host.caller.principal],
    );
    for (const row of rows) matches.add(row.draft_id);
  }
  const prompts = [];
  const limit = input.limit ?? 50;
  for (const access of visible) {
    if (query !== "" && !matches.has(access.artifact.id)) continue;
    const prompt = yield* load(access);
    if (prompt === undefined || (input.status !== undefined && prompt.status !== input.status))
      continue;
    if (prompts.length === limit) {
      return { prompts, nextCursor: prompts[limit - 1]?.draftId ?? "" };
    }
    const { body: _body, source: _source, outcomeNotes: _notes, ...entry } = prompt;
    prompts.push(entry);
  }
  return { prompts };
});

/** Commit the row in the same transaction as the metadata, tag index and immutable checkpoint. */
export const storePrompt = Effect.fn("prompt.store")(function* (
  sql: Sql,
  id: string,
  actor: string,
  change: PromptChange,
) {
  const state = yield* readState(sql, id);
  if (change.sequence !== state.doc_seq) {
    return yield* new ArtifactConflict({ message: "Prompt documents changed. Read them again." });
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const row = yield* readDocRow(sql, id, "prompt");
  yield* storeRow(sql, { id, path: "prompt", actor, nowMs }, row, change.value);
  yield* sql.run("UPDATE artifact_state SET checkpoint_at=? WHERE draft_id=?", [nowMs, id]);
});

const placeholder = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/gu;
const save = Effect.fn("prompt.save")(function* (
  input: typeof Upsert.Type | typeof Patch.Type,
  patch: boolean,
) {
  const host = yield* ArtifactHost;
  const access =
    input.draftId === undefined
      ? undefined
      : yield* promptAccess(input.draftId, input.tags === undefined ? "edit" : "owner");
  const artifact = access?.artifact;
  const visibility = "visibility" in input ? input.visibility : undefined;
  if (artifact !== undefined && visibility !== undefined)
    return yield* invalid("Change visibility with update_artifact.");
  const sequence = artifact === undefined ? 0 : (yield* readState(host.sql, artifact.id)).doc_seq;
  const previous =
    artifact === undefined ? undefined : yield* readDocRow(host.sql, artifact.id, "prompt");
  yield* checkIfMatch(input.ifMatch, previous);
  const current =
    patch && previous !== undefined
      ? Option.getOrUndefined(decodePrompt(previous.body))
      : undefined;
  if (patch && current === undefined)
    return yield* new ArtifactNotFound({ message: "Prompt not found." });
  const template = input.body ?? current?.body;
  const usage = input.whenToUse ?? current?.when_to_use;
  if (template === undefined || usage === undefined)
    return yield* invalid("Send body and whenToUse.");
  const variables = [...(input.variables ?? current?.variables ?? [])];
  const names = new Set(variables.map((v) => v.name));
  if (names.size !== variables.length)
    return yield* invalid("Each variable must have a unique name.");
  for (const match of template.matchAll(placeholder)) {
    const name = match[1] ?? "";
    if (!names.has(name)) {
      variables.push({ name, required: true });
      names.add(name);
    }
  }
  const source = input.source ?? current?.source;
  const notes = input.outcomeNotes ?? current?.outcome_notes;
  const value: typeof PromptDocument.Type = {
    body: template,
    when_to_use: usage,
    variables,
    status: input.status ?? current?.status ?? "active",
    ...(source === undefined ? {} : { source }),
    ...(notes === undefined ? {} : { outcome_notes: notes }),
  };
  const encoded = JSON.stringify(value);
  if (utf8Size(encoded) > MAX_DOC_BYTES)
    return yield* new ArtifactLimit({ message: "The prompt exceeds the document size limit." });
  const snapshot = yield* checkpointFiles(artifact, {
    path: "prompt",
    body: encoded,
    rev: (previous?.rev ?? sequence) + 1,
  });
  const prompt = { value, sequence, tags: input.tags, snapshot };
  const title = input.title?.trim().slice(0, 200);
  const stored =
    artifact === undefined
      ? yield* host.registry.create({
          type: "prompt",
          owner: host.caller.principal,
          title: title || "Untitled",
          visibility: visibility ?? "private",
          folder: null,
          typeLayer: null,
          prompt,
        })
      : yield* host.registry.update(artifact.id, { title, prompt });
  return yield* getPrompt({ draftId: stored.id });
});

const common = { surfaces: ["mcp"], failure: Failure } as const;
export const promptCapabilities = [
  implement(
    defineContract("list_prompts", {
      ...common,
      authorization: invoke("prompt.list"),
      annotations: { title: "List prompts", readOnly: true, idempotent: true },
      description:
        "List visible prompt templates and their arguments. Filter by text or status and follow nextCursor for more results.",
      input: ListInput,
      output: Schema.Struct({
        prompts: Schema.Array(Schema.Struct(summary)),
        nextCursor: Schema.optionalKey(Schema.String),
      }),
    }),
    listPrompts,
  ),
  implement(
    defineContract("get_prompt", {
      ...common,
      authorization: invoke("prompt.get"),
      annotations: { title: "Get prompt", readOnly: true, idempotent: true },
      description:
        "Read a prompt by draft ID, including its template, variables, revision and outcome notes.",
      input: Schema.Struct({ draftId }),
      output: Prompt,
    }),
    getPrompt,
  ),
  implement(
    defineContract("upsert_prompt", {
      ...common,
      authorization: invoke("prompt.upsert"),
      annotations: { title: "Upsert prompt", destructive: true },
      description:
        "Create a private prompt or replace an existing template by draft ID. Each save records a version. Use patch_prompt for partial edits.",
      input: Upsert,
      output: Prompt,
    }),
    (input) => save(input, false),
  ),
  implement(
    defineContract("patch_prompt", {
      ...common,
      authorization: invoke("prompt.patch"),
      annotations: { title: "Patch prompt" },
      description:
        "Change selected fields of an existing prompt and save a version. Use ifMatch to avoid overwriting a newer revision.",
      input: Patch,
      output: Prompt,
    }),
    (input) => save(input, true),
  ),
];

const parsePage = Schema.decodeUnknownOption(Page);
const parseGet = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.NonEmptyString,
    arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);

export const nativePrompts = Effect.fn("prompt.native")(function* (
  method: "prompts/list" | "prompts/get",
  params: unknown,
) {
  if (method === "prompts/list") {
    const page = parsePage(params === undefined ? {} : params);
    if (Option.isNone(page)) return yield* invalid("Invalid prompt cursor.");
    const result = yield* listPrompts(page.value);
    return {
      ...result,
      prompts: result.prompts.map((p) => ({
        name: p.draftId,
        title: p.title,
        description: p.whenToUse,
        arguments: p.variables.map((v) => ({
          name: v.name,
          description: v.description,
          required: v.required === true && v.default === undefined,
        })),
      })),
    };
  }
  const parsed = parseGet(params);
  if (Option.isNone(parsed)) return yield* invalid("Send a prompt name and string arguments.");
  const p = yield* getPrompt({ draftId: parsed.value.name });
  const args = new Map(Object.entries(parsed.value.arguments ?? {}));
  const values = new Map<string, string>();
  for (const variable of p.variables) {
    const value = args.get(variable.name) ?? variable.default;
    if (variable.required && value === undefined)
      return yield* invalid(`Missing argument: ${variable.name}`);
    values.set(variable.name, value ?? "");
    args.delete(variable.name);
  }
  if (args.size > 0) return yield* invalid("Unexpected prompt arguments.");
  // Count substitutions before rendering so repeated placeholders cannot amplify the request unboundedly.
  let size = p.body.length;
  for (const match of p.body.matchAll(placeholder)) {
    const value = values.get(match[1] ?? "");
    if (value === undefined) return yield* invalid("Unknown prompt variable.");
    size += value.length - match[0].length;
    if (size > MAX_DOC_BYTES) return yield* invalid("Rendered prompt is too large.");
  }
  const text = p.body.replace(placeholder, (_, name: string) => values.get(name) ?? "");
  return {
    description: p.whenToUse,
    messages: [{ role: "user", content: { type: "text", text } }],
  };
});
