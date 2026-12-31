import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import {
  Approval,
  ApprovalDenied,
  AuthorizationDenied,
  Authorize,
  defineContract,
  implement,
  InvalidInput,
  toMcpTools,
} from "../src/index.ts";
import { admin, approved, cliOnly, echo, greet, httpOnly, NotFound, surface } from "./fixtures.ts";

const tools = toMcpTools([echo, greet, surface, approved, admin, httpOnly, cliOnly]);

const find = (name: string) => {
  const [tool] = tools.filter((candidate) => candidate.name === name);
  assert.isDefined(tool);
  return tool;
};

const decodeInvalidInput = Schema.decodeUnknownSync(InvalidInput);
const decodeNotFound = Schema.decodeUnknownSync(NotFound);
const decodeAuthorizationDenied = Schema.decodeUnknownSync(AuthorizationDenied);
const decodeApprovalDenied = Schema.decodeUnknownSync(ApprovalDenied);

const allowAll = Layer.mergeAll(Authorize.allowAll, Approval.allowAll);

describe("toMcpTools", () => {
  it("leaves out contracts that do not opt into the mcp surface", () => {
    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ["echo", "greet", "surface", "approved", "admin", "httpOnly"],
    );
  });

  it("derives the JSON Schema of the input", () => {
    const { inputSchema } = find("echo");

    assert.strictEqual(inputSchema["type"], "object");
    assert.deepStrictEqual(inputSchema["required"], ["text"]);
    assert.deepStrictEqual(inputSchema["properties"], {
      text: { description: "Text to repeat", type: "string" },
      times: { type: "number" },
    });
  });

  it("normalizes an empty input struct to an empty object schema", () => {
    assert.deepStrictEqual(find("surface").inputSchema, {
      additionalProperties: false,
      properties: {},
      type: "object",
    });
  });

  it("keeps the contract name and inlines named schemas on both sides of an MCP rename", () => {
    const item = Schema.Struct({ id: Schema.String }).annotate({ identifier: "Item" });
    const contract = defineContract("item_get", {
      mcpName: "get_item",
      annotations: { title: "Get item", readOnly: true },
      description: "Read one item.",
      input: Schema.Struct({ item }),
      output: Schema.Struct({ items: Schema.Array(item) }),
      failure: Schema.Never,
    });
    const [tool] = toMcpTools([
      implement(contract, (input) => Effect.succeed({ items: [input.item] })),
    ]);
    assert.isDefined(tool);
    assert.strictEqual(tool.contractName, "item_get");
    assert.strictEqual(tool.name, "get_item");
    assert.strictEqual(tool.title, "Get item");
    assert.notMatch(JSON.stringify([tool.inputSchema, tool.outputSchema]), /\$(?:ref|defs)/u);
    assert.deepStrictEqual(tool.outputSchema["required"], ["items"]);
    assert.include(JSON.stringify(tool.outputSchema), '"id":{"type":"string"}');
  });

  it("derives access and the MCP hints from the contract annotations", () => {
    assert.strictEqual(find("echo").access, "ro");
    assert.strictEqual(find("approved").access, "rw");
    assert.deepStrictEqual(find("echo").annotations, {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: true,
      title: "Echo",
    });
    assert.strictEqual(find("approved").annotations.destructiveHint, true);
    assert.deepStrictEqual(find("echo").surfaces, ["http", "cli", "mcp"]);
    assert.strictEqual(find("echo").description, "Repeat text a number of times");
  });

  it.effect("runs the handler with CurrentSurface = mcp and encodes the output", () =>
    Effect.gen(function* execute() {
      assert.deepStrictEqual(yield* find("surface").execute({}), { surface: "mcp" });
      assert.deepStrictEqual(yield* find("echo").execute({ text: "ab", times: 2 }), {
        text: "abab",
      });
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("treats omitted arguments as an empty object", () =>
    Effect.gen(function* omitted() {
      assert.deepStrictEqual(yield* find("surface").execute(undefined), { surface: "mcp" });
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("still rejects null and non-object arguments", () =>
    Effect.gen(function* rejected() {
      const nullFailure = yield* find("echo").execute(null).pipe(Effect.flip);
      const textFailure = yield* find("echo").execute("nope").pipe(Effect.flip);

      assert.isString(decodeInvalidInput(nullFailure).message);
      assert.isString(decodeInvalidInput(textFailure).message);
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("fails with InvalidInput for arguments that do not decode", () =>
    Effect.gen(function* invalid() {
      const failure = yield* find("echo").execute({ times: "many" }).pipe(Effect.flip);

      assert.include(decodeInvalidInput(failure).message, "text");
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("keeps the typed failure of the capability", () =>
    Effect.gen(function* typed() {
      const failure = yield* find("greet").execute({ name: "nobody" }).pipe(Effect.flip);

      assert.strictEqual(decodeNotFound(failure).subject, "nobody");
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("enforces Authorize", () =>
    Effect.gen(function* authorized() {
      const failure = yield* find("admin")
        .execute({ id: "k1" })
        .pipe(Effect.provide(Layer.mergeAll(Authorize.denyAll, Approval.allowAll)), Effect.flip);

      assert.strictEqual(decodeAuthorizationDenied(failure).verdict, "forbidden");
      assert.deepStrictEqual(yield* find("admin").execute({ id: "k1" }), { revoked: "k1" });
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("enforces Approval", () =>
    Effect.gen(function* approval() {
      const failure = yield* find("approved")
        .execute({ message: "go" })
        .pipe(Effect.provide(Approval.denyAll), Effect.flip);

      assert.strictEqual(decodeApprovalDenied(failure).reason, "Approval is required");
      assert.deepStrictEqual(yield* find("approved").execute({ message: "go" }), { ok: true });
    }).pipe(Effect.provide(allowAll)),
  );

  it.effect("refuses a capability whose authorization excludes the mcp surface", () =>
    Effect.gen(function* surfaceCheck() {
      const failure = yield* find("httpOnly").execute({}).pipe(Effect.flip);

      assert.strictEqual(decodeAuthorizationDenied(failure).verdict, "forbidden");
    }).pipe(Effect.provide(allowAll)),
  );
});
