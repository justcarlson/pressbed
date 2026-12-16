import { Console, Effect, Option, Predicate, Schema, SchemaAST } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { Approval } from "./approval.ts";
import { failureSchemaOf } from "./contract.ts";
import { isOptionalField } from "./fields.ts";
import { InvalidInput } from "./invalid-input.ts";
import type { AnyContract, Capability, PlainSchema } from "./contract.ts";
import { CurrentSurface } from "./surface.ts";

export interface ToCommandOptions<Output> {
  readonly name?: string | undefined;
  /** Field names read as positional arguments instead of flags. */
  readonly positional?: readonly string[] | undefined;
  /** Human output. `--json` bypasses it. */
  readonly render?: ((output: Output) => string) | undefined;
}

const JSON_FLAG = "json";
const APPROVAL_FLAG = "yes";

/** `maxUses` becomes `max-uses`. */
export const toFlagName = (field: string): string =>
  field.replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

type ReservedField<C extends AnyContract> =
  | typeof JSON_FLAG
  | (C["needsApproval"] extends true ? typeof APPROVAL_FLAG : never);

/** Fails the build when an input field would shadow a built-in flag. */
type ReservedFieldsCheck<C extends AnyContract> = [
  Extract<keyof C["input"]["fields"], ReservedField<C>>,
] extends [never]
  ? unknown
  : Readonly<Record<"input field clashes with a reserved CLI flag (json, yes)", never>>;

type FieldKind = "string" | "number" | "boolean" | "literals" | "json";

interface FieldSpec {
  readonly description: string | undefined;
  readonly kind: FieldKind;
  readonly literals: readonly string[];
  readonly optional: boolean;
}

const literalOf = (ast: SchemaAST.AST): string | undefined =>
  SchemaAST.isLiteral(ast) && Predicate.isString(ast.literal) ? ast.literal : undefined;

const primitiveKind = (ast: SchemaAST.AST): FieldKind => {
  if (SchemaAST.isString(ast)) {
    return "string";
  }
  if (SchemaAST.isNumber(ast)) {
    return "number";
  }
  return SchemaAST.isBoolean(ast) ? "boolean" : "json";
};

const describeField = (field: PlainSchema): FieldSpec => {
  // Flags carry the encoded form; `decodeInput` is the one decode pass.
  let ast: SchemaAST.AST = SchemaAST.toEncoded(field.ast);
  let optional = isOptionalField(field);
  const description = SchemaAST.resolveDescription(field.ast);

  if (SchemaAST.isUnion(ast)) {
    const members = ast.types.filter((member) => !SchemaAST.isUndefined(member));
    optional = optional || members.length < ast.types.length;
    const [only] = members;

    if (members.length !== 1 || only === undefined) {
      const literals = members.map(literalOf);
      return literals.every((literal) => literal !== undefined)
        ? { description, kind: "literals", literals, optional }
        : { description, kind: "json", literals: [], optional };
    }
    ast = only;
  }

  const literal = literalOf(ast);
  return literal === undefined
    ? { description, kind: primitiveKind(ast), literals: [], optional }
    : { description, kind: "literals", literals: [literal], optional };
};

const JsonValue = Schema.fromJsonString(Schema.Unknown);

const flagBuilders = {
  boolean: (name, _field, spec) =>
    spec.optional ? Flag.Boolean(name) : Flag.Boolean(name).pipe(Flag.withDefault(false)),
  json: (name) => Flag.String(name).pipe(Flag.withSchema(JsonValue), Flag.withMetavar("JSON")),
  literals: (name, _field, spec) => Flag.Literals(name, spec.literals),
  number: (name) => Flag.Finite(name),
  string: (name) => Flag.String(name),
} satisfies Record<
  FieldKind,
  (name: string, field: PlainSchema, spec: FieldSpec) => Flag.Flag<unknown>
>;

const flagFor = (name: string, field: PlainSchema): Flag.Flag<unknown> => {
  const spec = describeField(field);
  const flagName = toFlagName(name);
  const base = flagBuilders[spec.kind](flagName, field, spec);
  const described =
    spec.description === undefined ? base : base.pipe(Flag.withDescription(spec.description));

  return spec.optional ? described.pipe(Flag.optional, Flag.map(Option.getOrUndefined)) : described;
};

const jsonArgument = (name: string, metavar: string) =>
  Argument.String(name).pipe(Argument.withSchema(JsonValue), Argument.withMetavar(metavar));

const argumentBuilders = {
  boolean: (name) => jsonArgument(name, "BOOLEAN"),
  json: (name) => jsonArgument(name, "JSON"),
  literals: (name, _field, spec) => Argument.Literals(name, spec.literals),
  number: (name) => Argument.Finite(name),
  string: (name) => Argument.String(name),
} satisfies Record<
  FieldKind,
  (name: string, field: PlainSchema, spec: FieldSpec) => Argument.Argument<unknown>
>;

const argumentFor = (name: string, field: PlainSchema): Argument.Argument<unknown> => {
  const spec = describeField(field);
  const base = argumentBuilders[spec.kind](toFlagName(name), field, spec);
  const described =
    spec.description === undefined ? base : base.pipe(Argument.withDescription(spec.description));

  return spec.optional
    ? described.pipe(Argument.optional, Argument.map(Option.getOrUndefined))
    : described;
};

const failureWithInvalidInput = (contract: AnyContract) =>
  Schema.Union([failureSchemaOf(contract), InvalidInput]);

/**
 * Project a capability onto `effect/cli`. Field `maxUses` becomes `--max-uses`.
 * `--json` prints `{"ok":true,"data":...}`, or `{"ok":false,"error":...}` on failure,
 * and the command still fails so the exit code stays non-zero.
 * The handler sees `CurrentSurface = "cli"`. `--yes` approves a `needsApproval`
 * capability; without it the approval gate refuses.
 */
export const toCommand = <C extends AnyContract, Requirements = never>(
  capability: Capability<C, Requirements> & ReservedFieldsCheck<C>,
  options?: ToCommandOptions<C["output"]["Type"]>,
) => {
  const { contract, handler } = capability;
  const positional = new Set(options?.positional);
  const render = options?.render;

  const config: Record<string, Flag.Flag<unknown> | Argument.Argument<unknown>> = {};

  for (const [name, field] of Object.entries(contract.input.fields)) {
    config[name] = positional.has(name) ? argumentFor(name, field) : flagFor(name, field);
  }

  config[JSON_FLAG] = Flag.Boolean(JSON_FLAG).pipe(
    Flag.withDefault(false),
    Flag.withDescription("Print machine-readable JSON"),
  );

  if (contract.needsApproval) {
    config[APPROVAL_FLAG] = Flag.Boolean(APPROVAL_FLAG).pipe(
      Flag.withDefault(false),
      Flag.withDescription("Approve this capability for this invocation"),
    );
  }

  const decodeInput = Schema.decodeUnknownEffect(contract.input);
  const encodeOutput = Schema.encodeEffect(contract.output);
  const encodeFailure = Schema.encodeUnknownEffect(failureWithInvalidInput(contract));

  const printFailure = (failure: unknown) =>
    encodeFailure(failure).pipe(
      Effect.catchTag("SchemaError", () => Effect.succeed({ _tag: "UnexpectedFailure" })),
      Effect.flatMap((error) => Console.log(JSON.stringify({ error, ok: false }))),
    );

  return Command.make(
    options?.name ?? contract.name,
    config,
    Effect.fn(`Capability.${contract.name}`)(function* runCommand(parsed) {
      const { [JSON_FLAG]: json, ...rest } = parsed;
      const { [APPROVAL_FLAG]: approvalFlag, ...withoutApproval } = rest;
      // `yes` is a flag only when approval is needed; otherwise it may be an input field.
      const fields = contract.needsApproval ? withoutApproval : rest;
      const yes = contract.needsApproval && approvalFlag === true;
      const provided = Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      );

      const run = Effect.gen(function* execute() {
        const input = yield* decodeInput(provided).pipe(
          Effect.catchTag("SchemaError", ({ message }) => new InvalidInput({ message })),
        );

        return yield* handler(input).pipe(
          Effect.provideService(CurrentSurface, "cli"),
          Effect.provide(yes ? Approval.allowAll : Approval.denyAll),
        );
      });

      const output = yield* json === true ? run.pipe(Effect.tapError(printFailure)) : run;

      if (json === true) {
        const data = yield* encodeOutput(output);
        return yield* Console.log(JSON.stringify({ data, ok: true }));
      }

      return yield* Console.log(
        render === undefined
          ? JSON.stringify(yield* encodeOutput(output), null, 2)
          : render(output),
      );
    }),
  ).pipe(Command.withDescription(contract.description));
};
