import { Context, Effect, Layer, Schema } from "effect";

import type { Surface } from "./surface.ts";

const reasons = {
  unauthenticated: "Authentication is required",
  forbidden: "Access is forbidden",
  "unknown-fail-closed": "Authorization is unavailable",
} as const;

/** The caller may not run this capability. Maps to HTTP 403. */
export class AuthorizationDenied extends Schema.TaggedError<
  AuthorizationDenied,
  { readonly brand: unique symbol }
>()("AuthorizationDenied", {
  capabilityName: Schema.String,
  verdict: Schema.Literals(["unauthenticated", "forbidden", "unknown-fail-closed"]),
  reason: Schema.String,
}) {
  static refusal(capabilityName: string, verdict: keyof typeof reasons) {
    return new AuthorizationDenied({ capabilityName, reason: reasons[verdict], verdict });
  }
}

export interface AuthorizationSpec {
  readonly action: string;
  readonly policyClass: "invoke" | "policy-admin";
  /** When set, the capability refuses every other surface. */
  readonly surfaces?: readonly Surface[];
}

export interface AuthorizationRequest extends AuthorizationSpec {
  readonly capabilityName: string;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- The decoded input is erased across heterogeneous capabilities.
  readonly input: unknown;
  readonly surface: Surface;
}

export interface AuthorizeService {
  readonly authorize: (request: AuthorizationRequest) => Effect.Effect<void, AuthorizationDenied>;
}

export class Authorize extends Context.Service<Authorize, AuthorizeService>()(
  "@pressbed/capability/Authorize",
) {
  static readonly denyAll = Layer.succeed(
    Authorize,
    Authorize.of({
      authorize: Effect.fn("Authorize.authorize")(function* denyAll({ capabilityName }) {
        return yield* AuthorizationDenied.refusal(capabilityName, "forbidden");
      }),
    }),
  );

  static readonly failClosedUnknown = Layer.succeed(
    Authorize,
    Authorize.of({
      authorize: Effect.fn("Authorize.authorize")(function* failClosed({ capabilityName }) {
        return yield* AuthorizationDenied.refusal(capabilityName, "unknown-fail-closed");
      }),
    }),
  );

  static readonly allowAll = Layer.succeed(
    Authorize,
    Authorize.of({
      authorize: Effect.fn("Authorize.authorize")(() => Effect.void),
    }),
  );
}
