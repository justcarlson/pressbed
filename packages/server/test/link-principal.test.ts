import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseLinkPrincipalArgs, runLinkPrincipal } from "../src/link-principal.ts";
import { Store } from "../src/store/store.ts";
import { storeLayer, tempDir } from "./support/harness.ts";

const OLD_ISS = "https://old.example.com";
const NEW_ISS = "https://new.example.com";

/** A data folder with one old-issuer principal that owns an account. */
const withFolder = <A, E>(body: (dataDir: string) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const dataDir = join(dir, "data");
      yield* Effect.gen(function* () {
        const store = yield* Store;
        yield* store.ensureAccount("acct-ada", "Ada");
        yield* store.ensureAccount("acct-bob", "Bob");
        yield* store.upsertPrincipal({
          issuer: OLD_ISS,
          subject: "old-ada",
          accountId: "acct-ada",
          email: "ada@example.com",
          emailVerified: true,
          displayName: "Ada",
          groups: [],
          instanceRole: null,
          workspaces: {},
        });
      }).pipe(Effect.provide(storeLayer(dataDir)));
      return yield* body(dataDir);
    }),
  );

interface Ran {
  readonly code: number;
  readonly out: Record<string, unknown>;
}

const decodeSummary = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any)),
);

/** Run the CLI and capture its JSON line. */
const cli = (dataDir: string, ...args: Array<string>) =>
  Effect.gen(function* () {
    let stdout = "";
    const code = yield* runLinkPrincipal(["--data-dir", dataDir, ...args], "test", {
      write: (stream, text) => {
        stdout += stream === "stdout" ? text : "";
      },
    });
    return { code, out: stdout.trim() === "" ? {} : decodeSummary(stdout) } as Ran;
  });

/** Every principal row, read straight from the database file. */
const rows = (dataDir: string) => {
  const db = new DatabaseSync(join(dataDir, "pressbed.db"), { readOnly: true });
  const found = db
    .prepare("SELECT issuer, subject, account_id, email, updated_at FROM principals ORDER BY 1, 2")
    .all();
  db.close();
  return found;
};

const LINK = ["--to-iss", NEW_ISS, "--to-sub", "new-ada", "--from-iss", OLD_ISS];

describe("link-principal", () => {
  it.effect("adds the new principal, keeps the old row byte for byte, and is idempotent", () =>
    withFolder((dataDir) =>
      Effect.gen(function* () {
        const before = rows(dataDir);
        const dry = yield* cli(dataDir, ...LINK, "--email", "ADA@example.com", "--dry-run");
        assert.deepStrictEqual(
          [dry.code, dry.out["status"], dry.out["applied"], dry.out["accountId"]],
          [0, "linked", false, "acct-ada"],
        );
        assert.deepStrictEqual(rows(dataDir), before);

        const applied = yield* cli(dataDir, ...LINK, "--email", "ada@example.com");
        assert.deepStrictEqual(
          [applied.code, applied.out["status"], applied.out["applied"]],
          [0, "linked", true],
        );
        const after = rows(dataDir);
        assert.strictEqual(after.length, 2);
        const old = before[0];
        assert.deepStrictEqual(
          after.find((row) => row["issuer"] === OLD_ISS),
          old,
        );
        assert.strictEqual(
          after.find((row) => row["issuer"] === NEW_ISS)?.["account_id"],
          "acct-ada",
        );

        const again = yield* cli(dataDir, ...LINK, "--email", "ada@example.com");
        assert.deepStrictEqual(
          [again.code, again.out["status"], again.out["applied"]],
          [0, "unchanged", false],
        );
        assert.deepStrictEqual(rows(dataDir), after);
      }),
    ),
  );

  it.effect("fails closed when the principal already belongs to another account", () =>
    withFolder((dataDir) =>
      Effect.gen(function* () {
        yield* cli(dataDir, "--to-iss", NEW_ISS, "--to-sub", "new-ada", "--account-id", "acct-bob");
        const before = rows(dataDir);
        const clash = yield* cli(
          dataDir,
          "--to-iss",
          NEW_ISS,
          "--to-sub",
          "new-ada",
          "--account-id",
          "acct-ada",
        );
        assert.deepStrictEqual(
          [clash.code, clash.out["ok"], clash.out["status"], clash.out["applied"]],
          [1, false, "conflict", false],
        );
        assert.deepStrictEqual(rows(dataDir), before);
      }),
    ),
  );

  it.effect("refuses an unknown account or email and a data folder with no database", () =>
    withFolder((dataDir) =>
      Effect.gen(function* () {
        const before = rows(dataDir);
        const noAccount = yield* cli(
          dataDir,
          "--to-iss",
          NEW_ISS,
          "--to-sub",
          "x",
          "--account-id",
          "missing",
        );
        assert.deepStrictEqual([noAccount.code, noAccount.out["status"]], [1, "account_not_found"]);
        const noEmail = yield* cli(dataDir, ...LINK, "--email", "nobody@example.com");
        assert.deepStrictEqual([noEmail.code, noEmail.out["status"]], [1, "account_not_found"]);
        assert.deepStrictEqual(rows(dataDir), before);
        const empty = yield* cli(join(dataDir, "nowhere"), ...LINK, "--email", "ada@example.com");
        assert.strictEqual(empty.code, 1);
      }),
    ),
  );

  it.effect("a login refresh never moves a linked principal to another account", () =>
    withFolder((dataDir) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const store = yield* Store;
          const refreshed = yield* store.upsertPrincipal({
            issuer: OLD_ISS,
            subject: "old-ada",
            accountId: "fresh-hash-account",
            email: "ada.new@example.com",
            emailVerified: true,
            displayName: "Ada",
            groups: ["team"],
            instanceRole: null,
            workspaces: {},
          });
          assert.strictEqual(refreshed?.["accountId"], "acct-ada");
          assert.strictEqual(refreshed?.["email"], "ada.new@example.com");
        }).pipe(Effect.provide(storeLayer(dataDir)));
      }),
    ),
  );

  it("rejects incomplete or mixed selectors", () => {
    for (const argv of [
      ["--to-iss", NEW_ISS, "--to-sub", "s"],
      ["--to-iss", NEW_ISS, "--to-sub", "s", "--from-iss", OLD_ISS],
      ["--to-iss", NEW_ISS, "--to-sub", "s", "--account-id", "a", "--email", "e@example.com"],
      ["--to-sub", "s", "--account-id", "a"],
      ["--to-iss", NEW_ISS, "--to-sub", "s", "--account-id", "a", "--bogus"],
    ]) {
      assert.property(parseLinkPrincipalArgs(argv), "usage");
    }
  });
});
