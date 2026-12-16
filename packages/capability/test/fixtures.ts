import { Effect, Schema } from "effect";

import { CurrentSurface, defineContract, implement } from "../src/index.ts";

export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  "NotFound",
  { subject: Schema.String },
) {}

const parseJsonValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** Parse a printed JSON line. */
export const parseLine = (line: unknown): unknown => parseJsonValue(line);

export const echoContract = defineContract("echo", {
  annotations: { idempotent: true, readOnly: true, title: "Echo" },
  description: "Repeat text a number of times",
  failure: Schema.Never,
  http: { method: "POST", path: "/echo" },
  input: Schema.Struct({
    text: Schema.String.annotate({ description: "Text to repeat" }),
    times: Schema.optionalKey(Schema.Finite),
  }),
  output: Schema.Struct({ text: Schema.String }),
});

export const echo = implement(echoContract, ({ text, times }) =>
  Effect.succeed({ text: text.repeat(times ?? 1) }),
);

export const greetContract = defineContract("greet", {
  annotations: { readOnly: true },
  description: "Greet someone by name",
  failure: NotFound,
  http: { method: "GET", path: "/greet/:name" },
  input: Schema.Struct({ name: Schema.String, shout: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ greeting: Schema.String }),
});

export const greet = implement(greetContract, ({ name, shout }) =>
  name === "nobody"
    ? Effect.fail(new NotFound({ subject: name }))
    : Effect.succeed({ greeting: shout === true ? `HELLO ${name}` : `hello ${name}` }),
);

export const approvedContract = defineContract("approved", {
  annotations: { destructive: true },
  description: "A capability that requires approval",
  failure: Schema.Never,
  input: Schema.Struct({ message: Schema.String }),
  needsApproval: true,
  output: Schema.Struct({ ok: Schema.Boolean }),
});

export const approved = implement(approvedContract, () => Effect.succeed({ ok: true }));

export const camelContract = defineContract("camel", {
  description: "A field in camelCase",
  failure: Schema.Never,
  input: Schema.Struct({
    maxUses: Schema.Int.check(Schema.isGreaterThan(0)),
    useTag: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({ maxUses: Schema.Int }),
});

export const camel = implement(camelContract, ({ maxUses }) => Effect.succeed({ maxUses }));

export const surfaceContract = defineContract("surface", {
  annotations: { readOnly: true },
  description: "Report the calling surface",
  failure: Schema.Never,
  input: Schema.Struct({}),
  output: Schema.Struct({ surface: Schema.String }),
});

export const surface = implement(surfaceContract, () =>
  Effect.gen(function* reportSurface() {
    return { surface: yield* CurrentSurface };
  }),
);

export const mixedContract = defineContract("mixed", {
  description: "Echo a mixed input back",
  failure: Schema.Never,
  input: Schema.Struct({
    enabled: Schema.Boolean,
    mode: Schema.Literals(["fast", "slow"]),
    tags: Schema.Array(Schema.String),
  }),
  output: Schema.Struct({
    enabled: Schema.Boolean,
    mode: Schema.Literals(["fast", "slow"]),
    tags: Schema.Array(Schema.String),
  }),
});

export const mixed = implement(mixedContract, (input) => Effect.succeed(input));

export const adminContract = defineContract("admin", {
  authorization: { action: "keys:admin", policyClass: "policy-admin" },
  description: "A capability behind the authorization gate",
  failure: Schema.Never,
  http: { method: "DELETE", path: "/keys/:id" },
  input: Schema.Struct({ id: Schema.String }),
  needsApproval: true,
  output: Schema.Struct({ revoked: Schema.String }),
});

export const admin = implement(adminContract, ({ id }) => Effect.succeed({ revoked: id }));

export const httpOnlyContract = defineContract("httpOnly", {
  authorization: { action: "keys:http", policyClass: "invoke", surfaces: ["http"] },
  description: "Authorization limited to the HTTP surface",
  failure: Schema.Never,
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
});

export const httpOnly = implement(httpOnlyContract, () => Effect.succeed({ ok: true }));

export const cliOnlyContract = defineContract("cliOnly", {
  description: "Only the CLI serves this",
  failure: Schema.Never,
  http: { method: "POST", path: "/cli-only" },
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  surfaces: ["cli"],
});

export const cliOnly = implement(cliOnlyContract, () => Effect.succeed({ ok: true }));
