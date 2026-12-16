/**
 * Who may ask for a turn token: the route reads the caller's own `artifact_get` view and allows
 * only an owner or an editor. The host rig holds one caller per role, so each role's real view is
 * judged here. The route itself answers 404 for a refused role, as for an unknown artifact.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mayMintTurn } from "../src/http/turn-token.ts";
import { inRig } from "./support/host-rig.ts";

describe("turn token mint authority", () => {
  it.effect("only an owner or an editor may mint; a viewer, commenter or stranger may not", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const verdicts: Record<string, boolean> = {};
        for (const [name, who] of [
          ["owner", rig.owner],
          ["editor", rig.editor],
          ["interactor", rig.interactor],
          ["commenter", rig.commenter],
          ["viewer", rig.viewer],
        ] as const) {
          const got = yield* rig.ok(who, "artifact_get", { ref: id });
          verdicts[name] = mayMintTurn(got.artifact);
        }
        assert.deepStrictEqual(verdicts, {
          owner: true,
          editor: true,
          interactor: false,
          commenter: false,
          viewer: false,
        });
        // A caller with no grant never sees a view at all.
        const stranger = yield* rig.run(rig.stranger, "artifact_get", { ref: id });
        assert.isFalse(stranger.ok);
      }),
    ),
  );

  it("refuses an odd view", () => {
    assert.isFalse(mayMintTurn({}));
    assert.isFalse(mayMintTurn({ role: "admin" }));
    assert.isFalse(mayMintTurn({ role: "Owner" }));
  });
});
