import { Effect } from "effect";

import { Approval } from "./approval.ts";
import { AuthorizationDenied, Authorize } from "./authorize.ts";
import { CallWatch } from "./call-watch.ts";
import type {
  AnyCapability,
  AnyContract,
  Capability,
  ContractFailureOf,
  InputOf,
  OutputOf,
} from "./contract.ts";
import { CurrentSurface } from "./surface.ts";

/**
 * Pair a contract with its handler. Every call runs
 * `CallWatch -> CurrentSurface -> Authorize -> Approval -> handler`.
 */
export function implement<C extends AnyContract, Requirements = never>(
  contract: C,
  handler: (
    input: InputOf<C>["Type"],
  ) => Effect.Effect<OutputOf<C>["Type"], ContractFailureOf<C>["Type"], Requirements>,
): Capability<C, Requirements>;
export function implement(
  contract: AnyContract,
  handler: (input: never) => Effect.Effect<unknown, unknown, unknown>,
): AnyCapability {
  const gated = Effect.fnUntraced(function* gated(input: never) {
    const watch = yield* CallWatch;

    const run = Effect.gen(function* gate() {
      const { authorization, name } = contract;

      const surface = yield* CurrentSurface;

      if (!contract.surfaces.includes(surface)) {
        return yield* AuthorizationDenied.refusal(name, "forbidden");
      }

      if (authorization !== undefined) {
        if (authorization.surfaces !== undefined && !authorization.surfaces.includes(surface)) {
          return yield* AuthorizationDenied.refusal(name, "forbidden");
        }

        const policy = yield* Authorize;
        yield* policy
          .authorize({ ...authorization, capabilityName: name, input, surface })
          .pipe(Effect.mapError(({ verdict }) => AuthorizationDenied.refusal(name, verdict)));
      }

      if (contract.needsApproval) {
        const approval = yield* Approval;
        yield* approval.approve(name, input);
      }

      return yield* handler(input);
    });

    return yield* watch.around(contract, input, run);
  });

  return { contract, handler: gated };
}
