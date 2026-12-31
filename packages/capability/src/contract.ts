import { Schema } from "effect";
import type { Effect } from "effect";

import { ApprovalDenied } from "./approval.ts";
import type { Approval } from "./approval.ts";
import { AuthorizationDenied } from "./authorize.ts";
import type { AuthorizationSpec, Authorize } from "./authorize.ts";
import { allSurfaces } from "./surface.ts";
import type { Surface } from "./surface.ts";

export interface Annotations {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly openWorld: boolean;
  readonly title?: string;
}

export type PlainSchema = Schema.Top & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

export type InputSchema = Schema.Struct<Record<string, PlainSchema>>;

export type HttpMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";

/** Where a capability lives on the HTTP surface. `:name` segments are input fields. */
export interface HttpRoute {
  readonly method: HttpMethod;
  readonly path: `/${string}`;
}

type SegmentParam<Segment extends string> = Segment extends `:${infer Name}` ? Name : never;

export type PathParamNames<Path extends string> = Path extends `${infer Segment}/${infer Rest}`
  ? SegmentParam<Segment> | PathParamNames<Rest>
  : SegmentParam<Path>;

type StrayParams<Http extends HttpRoute, Input extends InputSchema> = Exclude<
  PathParamNames<Http["path"]>,
  keyof Input["fields"]
>;

/** Fails the build when a `:param` in the path is not an input field. */
export type RouteParamsCheck<Http, Input extends InputSchema> = Http extends HttpRoute
  ? [StrayParams<Http, Input>] extends [never]
    ? unknown
    : Readonly<
        Record<`path parameter :${StrayParams<Http, Input> & string} is not an input field`, never>
      >
  : unknown;

export type ApprovalRequirement<NeedsApproval extends boolean> = NeedsApproval extends false
  ? never
  : Approval;

export type AuthorizationRequirement<Auth> = Auth extends AuthorizationSpec ? Authorize : never;

type ApprovalFailure<
  Failure extends PlainSchema,
  NeedsApproval extends boolean,
> = NeedsApproval extends false ? Failure : Schema.Union<readonly [Failure, typeof ApprovalDenied]>;

export type FailureSchemaOf<
  Failure extends PlainSchema,
  NeedsApproval extends boolean,
  Auth extends AuthorizationSpec | undefined = undefined,
> = Auth extends AuthorizationSpec
  ? Schema.Union<readonly [ApprovalFailure<Failure, NeedsApproval>, typeof AuthorizationDenied]>
  : ApprovalFailure<Failure, NeedsApproval>;

export interface Contract<
  Name extends string,
  Input extends InputSchema,
  Output extends PlainSchema,
  Failure extends PlainSchema,
  NeedsApproval extends boolean = false,
  Http extends HttpRoute | undefined = undefined,
  Auth extends AuthorizationSpec | undefined = undefined,
> {
  readonly name: Name;
  /** The public MCP name. The contract name stays callable during a rename. */
  readonly mcpName?: string | undefined;
  readonly description: string;
  readonly input: Input;
  readonly output: Output;
  readonly failure: Failure;
  readonly annotations: Annotations;
  readonly needsApproval: NeedsApproval;
  readonly authorization: Auth;
  readonly http: Http;
  /** The surfaces that may project this contract. Defaults to all three. */
  readonly surfaces: readonly Surface[];
}

export type AnyContract = Contract<
  string,
  InputSchema,
  PlainSchema,
  PlainSchema,
  boolean,
  HttpRoute | undefined,
  AuthorizationSpec | undefined
>;

export type InputOf<C extends AnyContract> = C["input"];
export type OutputOf<C extends AnyContract> = C["output"];
export type ContractFailureOf<C extends AnyContract> = C["failure"];

/** The failure union a caller sees: the handler's own plus the gate's refusals. */
export type FailureOf<C extends AnyContract> = FailureSchemaOf<
  C["failure"],
  C["needsApproval"],
  C["authorization"]
>;

export type GateRequirements<C extends AnyContract> =
  | ApprovalRequirement<C["needsApproval"]>
  | AuthorizationRequirement<C["authorization"]>;

/** A contract paired with a handler. The handler already runs behind the gate. */
export interface Capability<C extends AnyContract, Requirements = never> {
  readonly contract: C;
  /** A call on a surface the contract does not list is refused with `AuthorizationDenied`. */
  readonly handler: (
    input: C["input"]["Type"],
  ) => Effect.Effect<
    C["output"]["Type"],
    FailureOf<C>["Type"] | AuthorizationDenied,
    Requirements | GateRequirements<C>
  >;
}

/** The erased form, for heterogeneous lists. */
export interface AnyCapability {
  readonly contract: AnyContract;
  // Method syntax keeps the parameter bivariant, so any capability fits the erased list.
  // oxlint-disable-next-line typescript/method-signature-style -- bivariance is the point.
  handler(input: AnyContract["input"]["Type"]): Effect.Effect<unknown, unknown, unknown>;
}

export interface DefineContractOptions<
  Input extends InputSchema,
  Output extends PlainSchema,
  Failure extends PlainSchema,
  NeedsApproval extends boolean = false,
  Http extends HttpRoute | undefined = undefined,
  Auth extends AuthorizationSpec | undefined = undefined,
> {
  /** The public MCP name. The contract name stays callable during a rename. */
  readonly mcpName?: string | undefined;
  readonly description: string;
  readonly input: Input;
  readonly output: Output;
  readonly failure: Failure;
  readonly annotations?: Partial<Annotations> | undefined;
  readonly needsApproval?: NeedsApproval | undefined;
  readonly authorization?: Auth;
  readonly http?: Http;
  readonly surfaces?: readonly Surface[] | undefined;
}

const defaultAnnotations: Annotations = {
  destructive: false,
  idempotent: false,
  openWorld: false,
  readOnly: false,
};

export function defineContract<
  const Name extends string,
  Input extends InputSchema,
  Output extends PlainSchema,
  Failure extends PlainSchema,
  const Http extends HttpRoute | undefined = undefined,
  const Auth extends AuthorizationSpec | undefined = undefined,
>(
  name: Name,
  options: DefineContractOptions<Input, Output, Failure, false, Http, Auth> &
    RouteParamsCheck<Http, Input>,
): Contract<Name, Input, Output, Failure, false, Http, Auth>;
export function defineContract<
  const Name extends string,
  Input extends InputSchema,
  Output extends PlainSchema,
  Failure extends PlainSchema,
  const Http extends HttpRoute | undefined = undefined,
  const Auth extends AuthorizationSpec | undefined = undefined,
>(
  name: Name,
  options: DefineContractOptions<Input, Output, Failure, true, Http, Auth> &
    RouteParamsCheck<Http, Input> & { readonly needsApproval: true },
): Contract<Name, Input, Output, Failure, true, Http, Auth>;
export function defineContract(
  name: string,
  options: DefineContractOptions<
    InputSchema,
    PlainSchema,
    PlainSchema,
    boolean,
    HttpRoute | undefined,
    AuthorizationSpec | undefined
  >,
): AnyContract {
  return {
    annotations: { ...defaultAnnotations, ...options.annotations },
    authorization: options.authorization,
    description: options.description,
    failure: options.failure,
    http: options.http,
    input: options.input,
    name,
    mcpName: options.mcpName,
    needsApproval: options.needsApproval ?? false,
    output: options.output,
    surfaces: options.surfaces ?? allSurfaces,
  };
}

/** The union of the handler's failure schema and the gate's refusals. */
export const failureSchemaOf = (contract: AnyContract): PlainSchema => {
  const schema = contract.needsApproval
    ? Schema.Union([contract.failure, ApprovalDenied])
    : contract.failure;

  const limitsSurfaces = !allSurfaces.every((surface) => contract.surfaces.includes(surface));

  return contract.authorization === undefined && !limitsSurfaces
    ? schema
    : Schema.Union([schema, AuthorizationDenied]);
};
