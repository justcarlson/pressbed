import { Effect, Schema } from "effect";
import type { JsonSchema } from "effect";

import type { AnyCapability, AnyContract, InputSchema } from "./contract.ts";
import { InvalidInput } from "./invalid-input.ts";
import { CurrentSurface } from "./surface.ts";
import type { Surface } from "./surface.ts";

/** The MCP tool hints a client may show. */
export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
  readonly title?: string;
}

export interface McpToolSpec<Requirements = unknown> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema.JsonSchema;
  readonly annotations: McpToolAnnotations;
  /** `"ro"` when the contract is read-only, else `"rw"`. Hosts gate `"rw"` behind a write scope. */
  readonly access: "ro" | "rw";
  readonly surfaces: readonly Surface[];
  /**
   * Decode `args`, run the capability with `CurrentSurface = "mcp"` and encode the
   * output. Authorize and Approval come from the layers the host provides.
   * Fails with `InvalidInput` for bad args, else with the capability's own failure.
   */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Tool arguments arrive from an MCP client as untyped JSON.
  readonly execute: (args: unknown) => Effect.Effect<unknown, unknown, Requirements>;
}

type HandlerRequirements<Capability> = Capability extends {
  readonly handler: (input: never) => Effect.Effect<unknown, unknown, infer Requirements>;
}
  ? Requirements
  : never;

const emptyObjectSchema: JsonSchema.JsonSchema = {
  additionalProperties: false,
  properties: {},
  type: "object",
};

const inputJsonSchema = (input: InputSchema): JsonSchema.JsonSchema => {
  const { definitions, schema } = Schema.toJsonSchemaDocument(input);
  const base = Object.keys(input.fields).length === 0 ? emptyObjectSchema : schema;

  return Object.keys(definitions).length === 0 ? base : { ...base, $defs: definitions };
};

const annotationsOf = ({ annotations }: AnyContract): McpToolAnnotations => ({
  destructiveHint: annotations.destructive,
  idempotentHint: annotations.idempotent,
  openWorldHint: annotations.openWorld,
  readOnlyHint: annotations.readOnly,
  ...(annotations.title === undefined ? {} : { title: annotations.title }),
});

const toTool = ({ contract, handler }: AnyCapability): McpToolSpec => {
  const decodeInput = Schema.decodeUnknownEffect(contract.input);
  const encodeOutput = Schema.encodeEffect(contract.output);

  return {
    access: contract.annotations.readOnly ? "ro" : "rw",
    annotations: annotationsOf(contract),
    description: contract.description,
    execute: (args) =>
      decodeInput(args === undefined ? {} : args).pipe(
        Effect.catchTag("SchemaError", ({ message }) => new InvalidInput({ message })),
        Effect.flatMap((input) => handler(input)),
        Effect.flatMap(encodeOutput),
        Effect.provideService(CurrentSurface, "mcp"),
      ),
    inputSchema: inputJsonSchema(contract.input),
    name: contract.name,
    surfaces: contract.surfaces,
  };
};

/** Project capabilities onto MCP tool specs. Contracts that opt out of `"mcp"` are skipped. */
export function toMcpTools<const Caps extends readonly AnyCapability[]>(
  capabilities: Caps,
): readonly McpToolSpec<HandlerRequirements<Caps[number]>>[];
export function toMcpTools(capabilities: readonly AnyCapability[]): readonly McpToolSpec[] {
  return capabilities.filter(({ contract }) => contract.surfaces.includes("mcp")).map(toTool);
}
