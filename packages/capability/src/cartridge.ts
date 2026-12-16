import { Effect } from "effect";

import type { AnyCapability } from "./contract.ts";

/** Where a cartridge stands in its life. Only `"destroyed"` may purge rows. */
export type Disposition = "enabled" | "disabled" | "removed" | "destroyed";

/**
 * The only storage a `destroy` hook gets: row deletes. It cannot drop a table,
 * so the schema version and snapshots survive a destroyed cartridge.
 */
export interface RowPurge {
  /** `DELETE FROM table WHERE column = value`. Resolves to the rows removed. */
  readonly deleteWhere: (table: string, column: string, value: string) => Effect.Effect<number>;
  /** `DELETE FROM table WHERE column LIKE prefix%`. Resolves to the rows removed. */
  readonly deleteByPrefix: (table: string, column: string, prefix: string) => Effect.Effect<number>;
}

export interface CartridgeSpec<Failure = never, Requirements = never> {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly AnyCapability[];
  readonly disposition: Disposition;
  /** Purge this cartridge's rows. Never `DROP TABLE`. Runs only for `"destroyed"`. */
  readonly destroy?: ((purge: RowPurge) => Effect.Effect<void, Failure, Requirements>) | undefined;
}

export const defineCartridge = <Failure = never, Requirements = never>(
  spec: CartridgeSpec<Failure, Requirements>,
): CartridgeSpec<Failure, Requirements> => spec;

/** The capabilities a host should serve: none unless the cartridge is enabled. */
export const activeCapabilities = (
  cartridge: CartridgeSpec<unknown, unknown>,
): readonly AnyCapability[] => (cartridge.disposition === "enabled" ? cartridge.capabilities : []);

/** Run the row purge. Does nothing unless the disposition is `"destroyed"`. */
export const destroyCartridge = <Failure, Requirements>(
  cartridge: CartridgeSpec<Failure, Requirements>,
  purge: RowPurge,
): Effect.Effect<void, Failure, Requirements> =>
  cartridge.disposition === "destroyed" && cartridge.destroy !== undefined
    ? cartridge.destroy(purge)
    : Effect.void;
