import { Context, Effect, Layer, Schema } from "effect";

/** A capability that needs approval was not approved. Maps to HTTP 403. */
export class ApprovalDenied extends Schema.TaggedError<
  ApprovalDenied,
  { readonly brand: unique symbol }
>()("ApprovalDenied", {
  capabilityName: Schema.String,
  reason: Schema.String,
}) {}

export interface ApprovalService {
  readonly approve: (
    capabilityName: string,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Every capability's decoded input passes through one gate, so its type is erased here.
    input: unknown,
  ) => Effect.Effect<void, ApprovalDenied>;
}

export class Approval extends Context.Service<Approval, ApprovalService>()(
  "@pressbed/capability/Approval",
) {
  static readonly denyAll = Layer.succeed(
    Approval,
    Approval.of({
      approve: Effect.fn("Approval.approve")(function* denyAll(capabilityName) {
        return yield* new ApprovalDenied({
          capabilityName,
          reason: "Approval is required",
        });
      }),
    }),
  );

  static readonly allowAll = Layer.succeed(
    Approval,
    Approval.of({
      approve: Effect.fn("Approval.approve")(() => Effect.void),
    }),
  );
}
