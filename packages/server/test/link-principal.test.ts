import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parseLinkPrincipalArgs,
  runCheckBindings,
  runLinkPrincipal,
} from "../src/link-principal.ts";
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

describe("check-bindings", () => {
  it.effect("reports only counts and never mutates the database", () =>
    withFolder((dataDir) =>
      Effect.gen(function* () {
        const path = join(dataDir, "plan.json");
        const file = join(dataDir, "pressbed.db");
        const binding = {
          issuer: NEW_ISS,
          subject: "creator",
          workspace: "owner",
          account_id: "local",
        };
        const report = (subject: string) =>
          Effect.gen(function* () {
            writeFileSync(
              path,
              JSON.stringify({ personal_workspaces: { bindings: [{ ...binding, subject }] } }),
            );
            const before = readFileSync(file);
            let result = "";
            const code = yield* runCheckBindings(
              ["--rbac-policy-file", path, "--data-dir", dataDir],
              {
                write: (_, line) => {
                  result += line;
                },
              },
            );
            assert.isTrue(readFileSync(file).equals(before));
            const values = decodeSummary(result);
            assert.isTrue(
              Object.values(values).every(
                (value) => typeof value === "boolean" || Number.isSafeInteger(value),
              ),
            );
            return { code, values };
          });
        const missing = yield* report(binding.subject);
        assert.strictEqual(missing.code, 1);
        assert.strictEqual(missing.values["missing"], 1);
        const link = (sub: string, account: string) =>
          cli(dataDir, "--to-iss", NEW_ISS, "--to-sub", sub, "--account-id", account);
        yield* link(binding.subject, "local");
        assert.deepStrictEqual(yield* report(binding.subject), {
          code: 0,
          values: {
            ok: true,
            planned: 1,
            matched: 1,
            missing: 0,
            stale: 0,
            conflicts: 0,
            duplicates: 0,
            orphanDrafts: 0,
            orphanPrincipals: 0,
            misplacedDrafts: 0,
          },
        });
        // An unset workspace falls back like the server: the owner's binding, then the legacy one.
        const seed = new DatabaseSync(file);
        seed.exec(
          "INSERT INTO drafts(draft_id,account_id,workspace,doc) VALUES" +
            "('own','local',NULL,'{}'),('null','anonymous',NULL,'{}'),('empty','anonymous','','{}')",
        );
        const fallback = yield* report(binding.subject);
        assert.strictEqual(fallback.code, 1);
        assert.strictEqual(fallback.values["misplacedDrafts"], 2);
        seed.exec("DELETE FROM drafts");
        seed.close();
        yield* link("alias", "local");
        yield* link("other", "acct-bob");
        const db = new DatabaseSync(file);
        db.exec(
          "INSERT INTO drafts(draft_id,account_id,workspace,doc) VALUES('sample','absent','owner','{}')",
        );
        db.exec("UPDATE principals SET account_id='absent' WHERE issuer='https://old.example.com'");
        db.close();
        const conflict = yield* report("other");
        assert.deepStrictEqual(conflict, {
          code: 1,
          values: {
            ok: false,
            planned: 1,
            matched: 0,
            missing: 0,
            stale: 2,
            conflicts: 1,
            duplicates: 1,
            orphanDrafts: 1,
            orphanPrincipals: 1,
            misplacedDrafts: 1,
          },
        });
      }),
    ),
  );
});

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

  it.effect(
    "a dry run on a read-only, database-only snapshot changes no byte and adds no file",
    () =>
      withFolder((dataDir) =>
        Effect.gen(function* () {
          // `VACUUM INTO` writes one file: no `drafts/` folder, no WAL, no SHM.
          const snapshot = join(dataDir, "..", "snapshot");
          mkdirSync(snapshot);
          const source = new DatabaseSync(join(dataDir, "pressbed.db"));
          source.exec(`VACUUM INTO '${join(snapshot, "pressbed.db")}'`);
          source.close();
          const dbFile = join(snapshot, "pressbed.db");
          const digest = () => createHash("sha256").update(readFileSync(dbFile)).digest("hex");
          const before = { sha: digest(), names: readdirSync(snapshot).sort() };
          chmodSync(dbFile, 0o400);
          chmodSync(snapshot, 0o500);
          yield* Effect.gen(function* () {
            const dry = yield* cli(snapshot, ...LINK, "--email", "ada@example.com", "--dry-run");
            assert.deepStrictEqual(
              [dry.code, dry.out["status"], dry.out["dryRun"], dry.out["applied"]],
              [0, "linked", true, false],
            );
            assert.strictEqual(dry.out["accountId"], "acct-ada");
            const missing = yield* cli(
              snapshot,
              ...LINK,
              "--email",
              "nobody@example.com",
              "--dry-run",
            );
            assert.deepStrictEqual([missing.code, missing.out["status"]], [1, "account_not_found"]);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                chmodSync(snapshot, 0o700);
                chmodSync(dbFile, 0o600);
              }),
            ),
          );
          assert.deepStrictEqual({ sha: digest(), names: readdirSync(snapshot).sort() }, before);
          assert.deepStrictEqual(before.names, ["pressbed.db"]);
        }),
      ),
  );

  it.effect("a dry run on a full data folder leaves the database file byte for byte", () =>
    withFolder((dataDir) =>
      Effect.gen(function* () {
        const dbFile = join(dataDir, "pressbed.db");
        const digest = () => createHash("sha256").update(readFileSync(dbFile)).digest("hex");
        // A read-only reader of a WAL database may add `-wal` and `-shm`. The main file and the
        // draft files must not change.
        const names = () =>
          readdirSync(dataDir)
            .filter((name) => !name.includes("-"))
            .sort();
        const before = { sha: digest(), names: names() };
        const dry = yield* cli(dataDir, ...LINK, "--email", "ada@example.com", "--dry-run");
        assert.strictEqual(dry.code, 0);
        assert.deepStrictEqual({ sha: digest(), names: names() }, before);
      }),
    ),
  );

  it.effect("reports an env conflict on stderr and exits 1", () =>
    Effect.gen(function* () {
      const saved = {
        pressbed: process.env["PRESSBED_DATA_DIR"],
        legacy: process.env["TAILPLAN_DATA_DIR"],
      };
      process.env["PRESSBED_DATA_DIR"] = "/data/one";
      process.env["TAILPLAN_DATA_DIR"] = "/data/two";
      const lines: Array<string> = [];
      let stdout = "";
      const code = yield* runLinkPrincipal(
        ["--to-iss", NEW_ISS, "--to-sub", "s", "--account-id", "acct-ada", "--dry-run"],
        "test",
        {
          write: (stream, text) => {
            if (stream === "stderr") {
              lines.push(text.trim());
            } else {
              stdout += text;
            }
          },
        },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const [key, value] of [
              ["PRESSBED_DATA_DIR", saved.pressbed],
              ["TAILPLAN_DATA_DIR", saved.legacy],
            ] as const) {
              if (value === undefined) {
                delete process.env[key];
              } else {
                process.env[key] = value;
              }
            }
          }),
        ),
      );
      assert.strictEqual(code, 1);
      assert.strictEqual(stdout, "");
      assert.deepStrictEqual(lines, [
        "PRESSBED_DATA_DIR and TAILPLAN_DATA_DIR are both set to different values; " +
          "unset TAILPLAN_DATA_DIR or make them match",
      ]);
    }),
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
