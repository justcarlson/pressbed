/**
 * `pressbed-server link-principal`: point a new sign-in principal at an existing account.
 *
 * Use it before a move to a new identity provider. The new `(issuer, subject)` row names the
 * account that the old one names, so the first login at the new provider lands on the same drafts
 * and API keys. The old principal row stays as it is, so the old provider keeps working.
 *
 * The command is idempotent. A repeat of the same link changes nothing. A principal that already
 * points at another account is a conflict: nothing is written and the exit status is 1.
 *
 * It opens the SQLite file directly, not through `Store.layer`. The store open creates folders,
 * switches to WAL, migrates, rebases draft paths and backfills search, which is wrong for a dry run
 * and for a snapshot with no `drafts/` folder. A dry run opens the file read-only and runs only
 * `SELECT` statements. An apply runs one transaction over `principals`, `accounts` and `audit_events`.
 */
import { NodeServices } from "@effect/platform-node";
import { Audit, Brand } from "@pressbed/core";
import { AuditSink } from "@pressbed/core/audit";
import { Effect, Exit, FileSystem, Layer, Option, Schema, type Scope } from "effect";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isoFromMillis } from "./store/util.ts";
import { RBACPolicy, draftWorkspaceSql } from "./store/rbac.ts";

export interface LinkPrincipalArgs {
  readonly dataDir: string | undefined;
  readonly toIssuer: string;
  readonly toSubject: string;
  readonly fromIssuer: string | undefined;
  readonly email: string | undefined;
  readonly accountId: string | undefined;
  readonly dryRun: boolean;
}

const VALUE_FLAGS: Readonly<Record<string, keyof LinkPrincipalArgs>> = {
  "data-dir": "dataDir",
  "to-iss": "toIssuer",
  "to-sub": "toSubject",
  "from-iss": "fromIssuer",
  email: "email",
  "account-id": "accountId",
};

export const LINK_PRINCIPAL_HELP = [
  "usage: pressbed-server link-principal --to-iss ISSUER --to-sub SUBJECT",
  "         (--from-iss ISSUER --email EMAIL | --account-id ID) [--data-dir DIR] [--dry-run]",
  "",
  "Link a new sign-in principal to an existing account. The old principal row is kept, so the",
  "old issuer still works. Prints one JSON line. Exit 0: linked or already linked.",
  "Exit 1: no such account, or the principal already belongs to another account. Exit 2: usage.",
  "",
].join("\n");

/** Parse the flags after `link-principal`. Accepts `--flag value` and `--flag=value`. */
export const parseLinkPrincipalArgs = (
  argv: ReadonlyArray<string>,
): LinkPrincipalArgs | { readonly usage: string } => {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const equals = arg.indexOf("=");
    const name = arg.startsWith("--") ? (equals < 0 ? arg : arg.slice(0, equals)).slice(2) : "";
    if (name === "dry-run" && equals < 0) {
      dryRun = true;
    } else if (name in VALUE_FLAGS) {
      const value = equals >= 0 ? arg.slice(equals + 1) : argv[index + 1];
      if (value === undefined || value === "" || (equals < 0 && value.startsWith("--"))) {
        return { usage: `argument --${name}: expected one argument` };
      }
      values.set(name, value);
      index += equals >= 0 ? 0 : 1;
    } else {
      return { usage: `unrecognized arguments: ${arg}` };
    }
  }
  const toIssuer = values.get("to-iss");
  const toSubject = values.get("to-sub");
  if (toIssuer === undefined || toSubject === undefined) {
    return { usage: "--to-iss and --to-sub are required" };
  }
  const fromIssuer = values.get("from-iss");
  const email = values.get("email");
  const accountId = values.get("account-id");
  if (accountId !== undefined && (fromIssuer !== undefined || email !== undefined)) {
    return { usage: "use --account-id, or --from-iss with --email, not both" };
  }
  if (accountId === undefined && (fromIssuer === undefined || email === undefined)) {
    return { usage: "give --account-id, or both --from-iss and --email" };
  }
  return {
    dataDir: values.get("data-dir"),
    toIssuer,
    toSubject,
    fromIssuer,
    email,
    accountId,
    dryRun,
  };
};

export interface LinkPrincipalOutcome {
  readonly exitCode: number;
  readonly summary: Readonly<Record<string, unknown>>;
  /** True when a row was written, so the caller emits the audit event after the commit. */
  readonly audited: boolean;
}

const failure = (
  status: string,
  args: LinkPrincipalArgs,
  extra: Readonly<Record<string, unknown>> = {},
): LinkPrincipalOutcome => ({
  exitCode: 1,
  audited: false,
  summary: { ok: false, status, dryRun: args.dryRun, applied: false, ...extra },
});

/** Any SQLite failure maps to this. Its message never carries a path or a statement. */
class LinkDatabaseError extends Schema.TaggedError<LinkDatabaseError>()("LinkDatabaseError", {
  message: Schema.String,
}) {}

/** Run one synchronous SQLite call. An exception becomes a typed failure. */
const sqlite = <A>(run: () => A): Effect.Effect<A, LinkDatabaseError> =>
  Effect.try({
    try: run,
    catch: () => new LinkDatabaseError({ message: "SQLite call failed" }),
  });

const exec = (db: DatabaseSync, sql: string): Effect.Effect<void, LinkDatabaseError> =>
  sqlite(() => {
    db.exec(sql);
  });

const AccountDoc = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeAccountDoc = Schema.decodeUnknownOption(AccountDoc);

/** The built-in ids, or a stored account whose record is a non-empty JSON object. */
const accountExists = (
  db: DatabaseSync,
  accountId: string,
): Effect.Effect<boolean, LinkDatabaseError> =>
  accountId === "local" || accountId === "anonymous"
    ? Effect.succeed(true)
    : Effect.map(
        sqlite(() => db.prepare("SELECT doc FROM accounts WHERE account_id = ?").get(accountId)),
        (row) => {
          const doc = row === undefined ? Option.none() : decodeAccountDoc(row["doc"]);
          return Option.isSome(doc) && Object.keys(doc.value).length > 0;
        },
      );

const resolveAndLink = (
  db: DatabaseSync,
  args: LinkPrincipalArgs,
  nowMillis: number,
): Effect.Effect<LinkPrincipalOutcome, LinkDatabaseError> =>
  Effect.gen(function* () {
    const email =
      args.accountId === undefined ? (args.email ?? "").trim().toLowerCase() : undefined;
    const matches =
      email === undefined
        ? [args.accountId]
        : (yield* sqlite(() =>
            db
              .prepare(
                "SELECT DISTINCT account_id FROM principals WHERE issuer = ? AND lower(email) = ?" +
                  " ORDER BY account_id",
              )
              .all(args.fromIssuer ?? "", email),
          )).map((row) => String(row["account_id"]));
    if (matches.length > 1) {
      return failure("ambiguous_account", args, { candidates: matches.length });
    }
    const target = matches[0];
    if (target === undefined || !(yield* accountExists(db, target))) {
      return failure("account_not_found", args);
    }
    const existing = yield* sqlite(() =>
      db
        .prepare("SELECT account_id FROM principals WHERE issuer = ? AND subject = ?")
        .get(args.toIssuer, args.toSubject),
    );
    const linkedTo = existing === undefined ? target : String(existing["account_id"]);
    const status =
      existing === undefined ? "linked" : linkedTo === target ? "unchanged" : "conflict";
    const applied = existing === undefined && !args.dryRun;
    if (applied) {
      const stamp = isoFromMillis(nowMillis);
      yield* sqlite(() => {
        db.prepare(
          "INSERT INTO principals (issuer, subject, account_id, email, email_verified, groups_json," +
            " workspaces_json, session_epoch, created_at, updated_at)" +
            " VALUES (?, ?, ?, ?, 0, '[]', '{}', 0, ?, ?)",
        ).run(args.toIssuer, args.toSubject, target, email ?? null, stamp, stamp);
        db.prepare(
          "INSERT INTO audit_events (ts, event_type, actor_account_id, actor_email, target_type," +
            " target_id, outcome, detail_json) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?)",
        ).run(
          stamp,
          "principal.link",
          "principal",
          args.toSubject,
          "success",
          JSON.stringify({ method: "bootstrap" }),
        );
      });
    }
    return {
      exitCode: status === "conflict" ? 1 : 0,
      audited: applied,
      summary: {
        ok: status !== "conflict",
        status,
        dryRun: args.dryRun,
        applied,
        accountId: linkedTo,
        to: { iss: args.toIssuer, sub: args.toSubject },
      },
    };
  });

/**
 * Resolve the account, then link. Never writes on a dry run, a repeat or a conflict. The caller
 * opens `db` read-only for a dry run: that path runs no pragma and no transaction. An apply runs
 * one `BEGIN IMMEDIATE` transaction, and rolls it back on any failure.
 */
export const linkPrincipal = (
  db: DatabaseSync,
  args: LinkPrincipalArgs,
  nowMillis: number,
): Effect.Effect<LinkPrincipalOutcome, LinkDatabaseError> =>
  args.dryRun
    ? resolveAndLink(db, args, nowMillis)
    : Effect.acquireUseRelease(
        exec(db, "BEGIN IMMEDIATE"),
        () => Effect.tap(resolveAndLink(db, args, nowMillis), exec(db, "COMMIT")),
        (_, exit) => (Exit.isFailure(exit) ? Effect.ignore(exec(db, "ROLLBACK")) : Effect.void),
      );

/** True when the `-wal` file next to the database holds data that a reader must see. */
const hasPendingWal = (dbPath: string): Effect.Effect<boolean> =>
  Effect.orElseSucceed(
    sqlite(() => statSync(`${dbPath}-wal`).size > 0),
    () => false,
  );

/** Open read-only, and prove the open by one read: a WAL file that cannot map `-shm` fails here. */
const openReadOnly = (target: string) =>
  Effect.tap(
    Effect.acquireRelease(
      sqlite(() => new DatabaseSync(target, { readOnly: true })),
      (db) => Effect.sync(() => db.close()),
    ),
    (db) => sqlite(() => db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()),
  );

/** Read-only for a dry run. Read-write with a busy timeout and foreign keys on for an apply. */
const openDatabase = (
  dbPath: string,
  dryRun: boolean,
): Effect.Effect<DatabaseSync, LinkDatabaseError, Scope.Scope> => {
  if (!dryRun) {
    return Effect.acquireRelease(
      sqlite(() => {
        const db = new DatabaseSync(dbPath);
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec("PRAGMA foreign_keys = ON");
        return db;
      }),
      (db) => Effect.sync(() => db.close()),
    );
  }
  return openReadOnly(dbPath).pipe(
    // A WAL database on a read-only mount cannot create its `-shm` file. With no pending WAL
    // content, an immutable read-only open sees the whole database and takes no lock.
    Effect.catch((error) =>
      Effect.flatMap(hasPendingWal(dbPath), (pending) =>
        pending ? Effect.fail(error) : openReadOnly(`${pathToFileURL(dbPath).href}?immutable=1`),
      ),
    ),
  );
};

const home = (): string => process.env["HOME"] ?? homedir();

/** Where the command writes. The default is the process streams. */
export interface LinkPrincipalOutput {
  readonly write: (stream: "stdout" | "stderr", text: string) => void;
}

const processOutput: LinkPrincipalOutput = {
  write: (stream, text) => {
    (stream === "stdout" ? process.stdout : process.stderr).write(text);
  },
};

/** One binding plan as the first parameter, then those of `draftWorkspaceSql`. */
const bindingCounts = (draftWorkspace: string) => `
  WITH plan AS (
    SELECT value->>'issuer' AS issuer, value->>'subject' AS subject,
      value->>'account_id' AS account_id, value->>'workspace' AS workspace
    FROM json_each(?)
  ), matches AS (
    SELECT b.account_id AS wanted, p.account_id AS actual FROM plan b
      LEFT JOIN principals p USING (issuer, subject)
  ), known AS (
    SELECT account_id FROM accounts UNION SELECT 'local' UNION SELECT 'anonymous'
  )
  SELECT
    (SELECT count(*) FROM plan) AS planned,
    (SELECT count(*) FROM matches WHERE wanted = actual) AS matched,
    (SELECT count(*) FROM matches WHERE actual IS NULL) AS missing,
    (SELECT count(*) FROM matches WHERE wanted <> actual) AS conflicts,
    (SELECT count(*) FROM principals p JOIN plan b USING (account_id)
      WHERE p.issuer <> b.issuer OR p.subject <> b.subject) AS stale,
    (SELECT count(*) FROM (SELECT account_id FROM principals JOIN plan USING (account_id)
      GROUP BY account_id HAVING count(*) > 1)) AS duplicates,
    (SELECT count(*) FROM principals p WHERE NOT EXISTS
      (SELECT 1 FROM known k WHERE k.account_id = p.account_id)) AS orphanPrincipals,
    (SELECT count(*) FROM drafts d WHERE d.deleted_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM known k WHERE k.account_id = coalesce(d.account_id, 'local'))) AS orphanDrafts,
    (SELECT count(*) FROM drafts d JOIN plan b ON b.workspace = ${draftWorkspace}
      WHERE d.deleted_at IS NULL AND coalesce(d.account_id, 'local') <> b.account_id) AS misplacedDrafts
`;

export const runCheckBindings = (
  argv: ReadonlyArray<string>,
  output: LinkPrincipalOutput = processOutput,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const [policyFlag, path, dirFlag, dir] = argv;
      if (
        argv.length !== 4 ||
        policyFlag !== "--rbac-policy-file" ||
        !path?.trim() ||
        dirFlag !== "--data-dir" ||
        !dir?.trim()
      ) {
        output.write("stderr", "usage: check-bindings --rbac-policy-file PATH --data-dir DIR\n");
        return 2;
      }
      const policy = yield* RBACPolicy.load(path);
      const { personal } = policy;
      const file = yield* Brand.resolveDbPath(resolve(dir));
      const fs = yield* FileSystem.FileSystem;
      if (!personal?.bindings.length || !(yield* fs.exists(file))) {
        output.write("stdout", '{"ok":false}\n');
        return 1;
      }
      const db = yield* openDatabase(file, true);
      const workspace = draftWorkspaceSql(policy);
      const counts = yield* sqlite(() =>
        db
          .prepare(bindingCounts(workspace.where))
          .get(JSON.stringify(personal.bindings), ...workspace.params),
      );
      const ok =
        counts !== undefined &&
        counts["planned"] === counts["matched"] &&
        Object.entries(counts).every(
          ([key, value]) => key === "planned" || key === "matched" || value === 0,
        );
      output.write("stdout", JSON.stringify({ ok, ...counts }) + "\n");
      return ok ? 0 : 1;
    }),
  ).pipe(
    Effect.provide(NodeServices.layer),
    Effect.catch(() =>
      Effect.sync(() => {
        output.write("stdout", '{"ok":false}\n');
        return 1;
      }),
    ),
  );

/** Run the command against the data folder and return the exit code. */
export const runLinkPrincipal = (
  argv: ReadonlyArray<string>,
  release: string,
  output: LinkPrincipalOutput = processOutput,
): Effect.Effect<number> => {
  const emit = (text: string, stream: "stdout" | "stderr"): Effect.Effect<void> =>
    Effect.sync(() => {
      output.write(stream, `${text}\n`);
    });
  // Audit lines go to stderr, so stdout carries only the JSON summary.
  const stderrSink = Layer.succeed(
    AuditSink,
    AuditSink.of({ write: (_stream, line) => emit(line, "stderr") }),
  );
  return Effect.gen(function* () {
    if (argv.includes("--help") || argv.includes("-h")) {
      yield* Effect.sync(() => output.write("stdout", LINK_PRINCIPAL_HELP));
      return 0;
    }
    const parsed = parseLinkPrincipalArgs(argv);
    if ("usage" in parsed) {
      yield* emit(`pressbed-server link-principal: ${parsed.usage}`, "stderr");
      return 2;
    }
    const fs = yield* FileSystem.FileSystem;
    // Two DATA_DIR names set to different values fail here, with a message that names both.
    const configured = parsed.dataDir ?? (yield* Brand.resolveEnv("DATA_DIR", { default: "" }));
    const dataDir = resolve(
      configured === ""
        ? yield* Brand.resolveConfigDir(home()).pipe(Effect.catch(() => Effect.succeed(home())))
        : configured,
    );
    // Do not create an empty database in a mistyped folder.
    const dbPath = yield* Brand.resolveDbPath(dataDir);
    if (!(yield* fs.exists(dbPath).pipe(Effect.orElseSucceed(() => false)))) {
      yield* emit(
        "pressbed-server link-principal: no Pressbed database in the data folder",
        "stderr",
      );
      return 1;
    }
    const audit = yield* Effect.gen(function* () {
      return yield* Audit.Audit;
    }).pipe(Effect.provide(Audit.layerFromEnv(release).pipe(Layer.provide(stderrSink))));
    const outcome = yield* Effect.scoped(
      Effect.flatMap(openDatabase(dbPath, parsed.dryRun), (db) =>
        linkPrincipal(db, parsed, Date.now()),
      ),
    );
    if (outcome.audited) {
      yield* audit.emit({
        event: "principal.link",
        targetType: "principal",
        targetId: parsed.toSubject,
        outcome: "success",
        detail: { method: "bootstrap" },
      });
    }
    yield* emit(JSON.stringify(outcome.summary), "stdout");
    return outcome.exitCode;
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.catchTag("EnvConflictError", (error) => Effect.as(emit(error.message, "stderr"), 1)),
    // One fixed line: a storage, audit-key or file-system failure never prints its details.
    Effect.catch(() =>
      Effect.as(
        emit(
          "pressbed-server link-principal: cannot open the data folder or its database",
          "stderr",
        ),
        1,
      ),
    ),
  );
};
