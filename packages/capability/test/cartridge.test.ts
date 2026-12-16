import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { activeCapabilities, defineCartridge, destroyCartridge } from "../src/index.ts";
import type { Disposition, RowPurge } from "../src/index.ts";
import { echo, greet } from "./fixtures.ts";

const purgeInto = (calls: Array<string>): RowPurge => ({
  deleteByPrefix: (table, column, prefix) =>
    Effect.sync(() => {
      calls.push(`DELETE FROM ${table} WHERE ${column} LIKE ${prefix}%`);
      return 2;
    }),
  deleteWhere: (table, column, value) =>
    Effect.sync(() => {
      calls.push(`DELETE FROM ${table} WHERE ${column} = ${value}`);
      return 1;
    }),
});

const cartridgeWith = (disposition: Disposition) =>
  defineCartridge({
    capabilities: [echo, greet],
    destroy: (purge) =>
      Effect.gen(function* destroy() {
        yield* purge.deleteWhere("notes", "cartridge_id", "notes");
        yield* purge.deleteByPrefix("kv", "key", "notes/");
      }),
    disposition,
    id: "notes",
    name: "Notes",
  });

describe("defineCartridge", () => {
  it("keeps the lifecycle metadata as given", () => {
    const cartridge = cartridgeWith("disabled");

    assert.strictEqual(cartridge.id, "notes");
    assert.strictEqual(cartridge.name, "Notes");
    assert.strictEqual(cartridge.disposition, "disabled");
    assert.deepStrictEqual(
      cartridge.capabilities.map(({ contract }) => contract.name),
      ["echo", "greet"],
    );
  });

  it("serves capabilities only while enabled", () => {
    assert.strictEqual(activeCapabilities(cartridgeWith("enabled")).length, 2);
    assert.strictEqual(activeCapabilities(cartridgeWith("disabled")).length, 0);
    assert.strictEqual(activeCapabilities(cartridgeWith("removed")).length, 0);
    assert.strictEqual(activeCapabilities(cartridgeWith("destroyed")).length, 0);
  });

  it.effect("runs the row purge only when destroyed", () =>
    Effect.gen(function* destroyed() {
      const calls: Array<string> = [];

      yield* destroyCartridge(cartridgeWith("enabled"), purgeInto(calls));
      yield* destroyCartridge(cartridgeWith("disabled"), purgeInto(calls));
      yield* destroyCartridge(cartridgeWith("removed"), purgeInto(calls));
      assert.deepStrictEqual(calls, []);

      yield* destroyCartridge(cartridgeWith("destroyed"), purgeInto(calls));
      assert.deepStrictEqual(calls, [
        "DELETE FROM notes WHERE cartridge_id = notes",
        "DELETE FROM kv WHERE key LIKE notes/%",
      ]);
    }),
  );

  it.effect("does nothing for a destroyed cartridge without a destroy hook", () =>
    Effect.gen(function* noHook() {
      const calls: Array<string> = [];
      const cartridge = defineCartridge({
        capabilities: [],
        disposition: "destroyed",
        id: "bare",
        name: "Bare",
      });

      yield* destroyCartridge(cartridge, purgeInto(calls));
      assert.deepStrictEqual(calls, []);
    }),
  );

  it.effect("carries the typed failure of the destroy hook", () =>
    Effect.gen(function* failing() {
      const cartridge = defineCartridge({
        capabilities: [],
        destroy: () => Effect.fail("purge failed" as const),
        disposition: "destroyed",
        id: "bad",
        name: "Bad",
      });

      const reason = yield* destroyCartridge(cartridge, purgeInto([])).pipe(Effect.flip);
      assert.strictEqual(reason, "purge failed");
    }),
  );

  it("gives the destroy hook row deletes only", () => {
    const purge = purgeInto([]);

    assert.deepStrictEqual(Object.keys(purge).sort(), ["deleteByPrefix", "deleteWhere"]);
  });
});
