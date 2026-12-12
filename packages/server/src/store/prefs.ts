/**
 * Per-user display preferences: the theme and the dashboard layout.
 *
 * They live in `meta_extra` under `prefs:<accountId>`, so a new column or table is not needed and
 * a sign-in that rewrites the account record cannot wipe them. A missing or damaged row reads as
 * "no preference", and the page falls back to the theme cookie and the grid layout.
 */
import { Effect, Option, Schema } from "effect";
import type { Db } from "./db.ts";
import type { StorageError } from "./errors.ts";

export const PREF_THEMES = ["system", "light", "dark"] as const;
export const PREF_LAYOUTS = ["grid", "list"] as const;

export const Prefs = Schema.Struct({
  theme: Schema.optional(Schema.Literals(PREF_THEMES)),
  layout: Schema.optional(Schema.Literals(PREF_LAYOUTS)),
});
export type Prefs = typeof Prefs.Type;

const decodePrefs = Schema.decodeUnknownOption(Schema.fromJsonString(Prefs));

const keyOf = (accountId: string): string => `prefs:${accountId}`;

/** The saved preferences of one account. Empty when there are none. */
export const getPrefs = (db: Db, accountId: string): Effect.Effect<Prefs, StorageError> =>
  Effect.map(
    db.get<{ readonly value: string }>("SELECT value FROM meta_extra WHERE key = ?", [
      keyOf(accountId),
    ]),
    (row) => {
      if (row === undefined) return {};
      return Option.getOrElse(decodePrefs(row.value), (): Prefs => ({}));
    },
  );

/** Merge `patch` into the saved preferences and return the result. */
export const setPrefs = (
  db: Db,
  accountId: string,
  patch: Prefs,
): Effect.Effect<Prefs, StorageError> =>
  db.tx(
    Effect.gen(function* () {
      const next: Prefs = { ...(yield* getPrefs(db, accountId)), ...patch };
      yield* db.run(
        "INSERT INTO meta_extra (key, value) VALUES (?, ?)" +
          " ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [keyOf(accountId), JSON.stringify(next)],
      );
      return next;
    }),
  );
