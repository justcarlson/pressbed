import { JsonSchema, Schema, SchemaAST } from "effect";

import { ApprovalDenied } from "./approval.ts";
import { AuthorizationDenied } from "./authorize.ts";
import type { AnyContract, HttpMethod, PlainSchema } from "./contract.ts";
import { isOptionalField } from "./fields.ts";

export interface OpenApiInfo {
  readonly title: string;
  readonly version: string;
  readonly description?: string | undefined;
}

export interface OpenApiParameter {
  readonly name: string;
  readonly in: "path" | "query";
  readonly required: boolean;
  readonly schema: JsonSchema.JsonSchema;
}

interface OpenApiContent {
  readonly content: {
    readonly "application/json": { readonly schema: JsonSchema.JsonSchema };
  };
}

export interface OpenApiOperation {
  readonly operationId: string;
  readonly summary: string;
  readonly description: string;
  readonly parameters: readonly OpenApiParameter[];
  readonly requestBody?: OpenApiContent & { readonly required: boolean };
  readonly responses: Readonly<Record<string, OpenApiContent & { readonly description: string }>>;
}

export interface OpenApiDocument {
  readonly openapi: "3.1.0";
  readonly info: OpenApiInfo;
  readonly paths: Readonly<
    Record<string, Readonly<Partial<Record<Lowercase<HttpMethod>, OpenApiOperation>>>>
  >;
  readonly components: { readonly schemas: JsonSchema.Definitions };
}

const methodKeys: Record<HttpMethod, Lowercase<HttpMethod>> = {
  DELETE: "delete",
  GET: "get",
  PATCH: "patch",
  POST: "post",
  PUT: "put",
};

type Resolve = (index: number) => JsonSchema.JsonSchema;

const hasBody = (method: HttpMethod): boolean =>
  method === "POST" || method === "PUT" || method === "PATCH";

const openApiPath = (path: string): string => path.replaceAll(/:([A-Za-z0-9_]+)/g, "{$1}");

const pathParamNames = (path: string): ReadonlySet<string> =>
  new Set(
    [...path.matchAll(/:([A-Za-z0-9_]+)/g)].flatMap(([, name]) =>
      name === undefined ? [] : [name],
    ),
  );

const refOf = (resolve: Resolve, index: number): { readonly schema: JsonSchema.JsonSchema } => ({
  schema: resolve(index),
});

/**
 * Build an OpenAPI 3.1 document from the contracts that declare `http` metadata
 * and the `"http"` surface. Path `:params` become path parameters, the other
 * fields become query parameters (GET, DELETE) or a JSON body (POST, PUT, PATCH).
 */
export const toOpenApiSpec = (
  contracts: readonly AnyContract[],
  info: OpenApiInfo,
): OpenApiDocument => {
  const pending: PlainSchema[] = [];
  const register = (schema: PlainSchema): number => pending.push(schema) - 1;

  const operations = contracts.flatMap((contract) => {
    const { http } = contract;

    if (http === undefined || !contract.surfaces.includes("http")) {
      return [];
    }

    const inPath = pathParamNames(http.path);
    const fields = Object.entries(contract.input.fields);
    const rest = Object.fromEntries(fields.filter(([name]) => !inPath.has(name)));

    const parameters = fields.flatMap(([name, field]) =>
      inPath.has(name) || !hasBody(http.method)
        ? [
            {
              field,
              index: register(field),
              location: inPath.has(name) ? "path" : "query",
              name,
            } as const,
          ]
        : [],
    );
    const bodyIndex =
      hasBody(http.method) && Object.keys(rest).length > 0
        ? register(Schema.Struct(rest))
        : undefined;
    const outputIndex = register(contract.output);
    const failureIndex = SchemaAST.isNever(contract.failure.ast)
      ? undefined
      : register(contract.failure);
    const gate = [
      ...(contract.needsApproval ? [ApprovalDenied] : []),
      ...(contract.authorization === undefined ? [] : [AuthorizationDenied]),
    ];
    const gateIndex = gate.length === 0 ? undefined : register(Schema.Union(gate));

    return [
      {
        build: (resolve: Resolve): [string, Lowercase<HttpMethod>, OpenApiOperation] => [
          openApiPath(http.path),
          methodKeys[http.method],
          {
            description: contract.description,
            operationId: contract.name,
            parameters: parameters.map(({ field, index, location, name }) => ({
              in: location,
              name,
              required: location === "path" || !isOptionalField(field),
              schema: resolve(index),
            })),
            ...(bodyIndex === undefined
              ? {}
              : {
                  requestBody: {
                    content: { "application/json": refOf(resolve, bodyIndex) },
                    required: true,
                  },
                }),
            responses: {
              "200": {
                content: { "application/json": refOf(resolve, outputIndex) },
                description: "Success",
              },
              ...(gateIndex === undefined
                ? {}
                : {
                    "403": {
                      content: { "application/json": refOf(resolve, gateIndex) },
                      description: "Forbidden",
                    },
                  }),
              ...(failureIndex === undefined
                ? {}
                : {
                    default: {
                      content: { "application/json": refOf(resolve, failureIndex) },
                      description: "Failure",
                    },
                  }),
            },
            summary: contract.annotations.title ?? contract.name,
          },
        ],
      },
    ];
  });

  const documents = pending.map((schema) => Schema.toJsonSchemaDocument(schema));
  const [first, ...others] = documents;
  const multi =
    first === undefined
      ? undefined
      : JsonSchema.toMultiDocumentOpenApi3_1({
          definitions: Object.assign({}, ...documents.map(({ definitions }) => definitions)),
          dialect: "draft-2020-12",
          schemas: [first.schema, ...others.map(({ schema }) => schema)],
        });
  const resolve: Resolve = (index) => multi?.schemas[index] ?? {};

  const paths: Record<string, Partial<Record<Lowercase<HttpMethod>, OpenApiOperation>>> = {};

  for (const { build } of operations) {
    const [path, method, operation] = build(resolve);
    paths[path] = { ...paths[path], [method]: operation };
  }

  return {
    components: { schemas: multi?.definitions ?? {} },
    info,
    openapi: "3.1.0",
    paths,
  };
};
