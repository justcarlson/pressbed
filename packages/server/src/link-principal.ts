/**
 * `pressbed-server link-principal`: point a new sign-in principal at an existing account.
 *
 * Use it before a move to a new identity provider. The new `(issuer, subject)` row names the
 * account that the old one names, so the first login at the new provider lands on the same drafts
 * and API keys. The old principal row stays as it is, so the old provider keeps working.
 *
 * The command is idempotent. A repeat of the same link changes nothing. A principal that already
 * points at another account is a conflict: nothing is written and the exit status is 1.
 */
import { NodeServices } from "@effect/platform-node";
import { Audit, Brand } from "@pressbed/core";
import { AuditSink } from "@pressbed/core/audit";
import { Effect, FileSystem, Layer } from "effect";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { StorageError } from "./store/errors.ts";
import { Store } from "./store/store.ts";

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
}

const failure = (
  status: string,
  args: LinkPrincipalArgs,
  extra: Readonly<Record<string, unknown>> = {},
): LinkPrincipalOutcome => ({
  exitCode: 1,
  summary: { ok: false, status, dryRun: args.dryRun, applied: false, ...extra },
});

/** Resolve the account, then link. Never writes on a dry run, a repeat or a conflict. */
export const linkPrincipal = (
  store: Store["Service"],
  args: LinkPrincipalArgs,
): Effect.Effect<LinkPrincipalOutcome, StorageError> =>
  Effect.gen(function* () {
    let accountId = args.accountId;
    let email: string | undefined;
    if (accountId === undefined) {
      email = (args.email ?? "").trim().toLowerCase();
      const matches = yield* store.principalAccountIdsByEmail(args.fromIssuer ?? "", email);
      if (matches.length === 0) {
        return failure("account_not_found", args);
      }
      if (matches.length > 1) {
        return failure("ambiguous_account", args, { candidates: matches.length });
      }
      accountId = matches[0];
    }
    if (accountId === undefined || (yield* store.account(accountId)) === undefined) {
      return failure("account_not_found", args);
    }
    const result = yield* store.linkPrincipal({
      issuer: args.toIssuer,
      subject: args.toSubject,
      accountId,
      email: email ?? null,
      dryRun: args.dryRun,
    });
    if (result.applied) {
      yield* store.audit({
        event: "principal.link",
        targetType: "principal",
        targetId: args.toSubject,
        detail: { method: "bootstrap" },
      });
    }
    const summary = {
      ok: result.status !== "conflict",
      status: result.status,
      dryRun: args.dryRun,
      applied: result.applied,
      accountId: result.accountId,
      to: { iss: args.toIssuer, sub: args.toSubject },
    };
    return { exitCode: result.status === "conflict" ? 1 : 0, summary };
  });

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
    const configured =
      parsed.dataDir ??
      (yield* Brand.resolveEnv("DATA_DIR").pipe(Effect.catch(() => Effect.succeed(""))));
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
    const audit = Audit.layerFromEnv(release).pipe(Layer.provide(stderrSink));
    const services = Store.layer(dataDir).pipe(
      Layer.provideMerge(Layer.mergeAll(audit, NodeServices.layer)),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* Store;
        const outcome = yield* linkPrincipal(store, parsed);
        yield* emit(JSON.stringify(outcome.summary), "stdout");
        return outcome.exitCode;
      }).pipe(Effect.provide(services)),
    );
  }).pipe(
    Effect.provide(NodeServices.layer),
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
