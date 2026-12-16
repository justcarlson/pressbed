import { assert, describe, it } from "@effect/vitest";

import { toOpenApiSpec } from "../src/index.ts";
import {
  adminContract,
  cliOnlyContract,
  echoContract,
  greetContract,
  surfaceContract,
} from "./fixtures.ts";

const spec = toOpenApiSpec(
  [echoContract, greetContract, adminContract, surfaceContract, cliOnlyContract],
  { title: "Test API", version: "1.0.0" },
);

describe("toOpenApiSpec", () => {
  it("declares OpenAPI 3.1 with the given info", () => {
    assert.strictEqual(spec.openapi, "3.1.0");
    assert.deepStrictEqual(spec.info, { title: "Test API", version: "1.0.0" });
  });

  it("emits a path per contract with http metadata and the http surface", () => {
    assert.deepStrictEqual(Object.keys(spec.paths).sort(), [
      "/echo",
      "/greet/{name}",
      "/keys/{id}",
    ]);
    assert.isDefined(spec.paths["/echo"]?.post);
    assert.isDefined(spec.paths["/greet/{name}"]?.get);
    assert.isDefined(spec.paths["/keys/{id}"]?.delete);
  });

  it("turns :params into path parameters and the rest into query parameters", () => {
    const parameters = spec.paths["/greet/{name}"]?.get?.parameters;

    assert.deepStrictEqual(parameters, [
      { in: "path", name: "name", required: true, schema: { type: "string" } },
      { in: "query", name: "shout", required: false, schema: { type: "boolean" } },
    ]);
  });

  it("puts the input of a POST in a JSON request body", () => {
    const operation = spec.paths["/echo"]?.post;

    assert.strictEqual(operation?.operationId, "echo");
    assert.strictEqual(operation?.summary, "Echo");
    assert.deepStrictEqual(operation?.parameters, []);
    assert.deepStrictEqual(operation?.requestBody, {
      content: {
        "application/json": {
          schema: {
            additionalProperties: true,
            properties: {
              text: { description: "Text to repeat", type: "string" },
              times: { type: "number" },
            },
            required: ["text"],
            type: "object",
          },
        },
      },
      required: true,
    });
  });

  it("describes the success response from the output schema", () => {
    assert.deepStrictEqual(spec.paths["/echo"]?.post?.responses["200"], {
      content: {
        "application/json": {
          schema: {
            additionalProperties: true,
            properties: { text: { type: "string" } },
            required: ["text"],
            type: "object",
          },
        },
      },
      description: "Success",
    });
  });

  it("adds 403 for the gate refusals and default for a typed failure", () => {
    assert.deepStrictEqual(Object.keys(spec.paths["/echo"]?.post?.responses ?? {}), ["200"]);
    assert.deepStrictEqual(Object.keys(spec.paths["/greet/{name}"]?.get?.responses ?? {}), [
      "200",
      "default",
    ]);
    assert.deepStrictEqual(Object.keys(spec.paths["/keys/{id}"]?.delete?.responses ?? {}), [
      "200",
      "403",
    ]);
  });

  it("keeps every $ref inside components.schemas", () => {
    const text = JSON.stringify(spec);

    assert.notInclude(text, "#/$defs/");
    assert.include(Object.keys(spec.components.schemas), "NotFoundEncoded");
    assert.include(text, "#/components/schemas/NotFoundEncoded");
    assert.include(Object.keys(spec.components.schemas), "AuthorizationDeniedEncoded");
    assert.include(Object.keys(spec.components.schemas), "ApprovalDeniedEncoded");
  });

  it("builds an empty document without http contracts", () => {
    const empty = toOpenApiSpec([surfaceContract], { title: "Empty", version: "0.0.0" });

    assert.deepStrictEqual(empty.paths, {});
    assert.deepStrictEqual(empty.components, { schemas: {} });
  });
});
