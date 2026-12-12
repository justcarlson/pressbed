/**
 * First-boot token bootstrap. Node only.
 *
 * With no `PRESSBED_TOKEN`, no explicit token file and no default secret file, the server makes
 * its own upload token: 32 random bytes, written once to `<DATA_DIR>/token` with mode 0600 and
 * reused on every restart. The raw token is never returned to a logger: callers print the path.
 */
import { Effect, FileSystem, Path, Predicate, Schema } from "effect";
import { randomBytes } from "node:crypto";

export class TokenBootstrapError extends Schema.TaggedError<TokenBootstrapError>()(
  "TokenBootstrapError",
  { message: Schema.String },
) {}

export interface BootstrapToken {
  readonly token: string;
  readonly path: string;
  /** True when this call made the token; false when it read an earlier one. */
  readonly created: boolean;
}

const fail = (message: string) => new TokenBootstrapError({ message });

/** A new token: 256 random bits, base64url. */
export const makeToken = (): string => randomBytes(32).toString("base64url");

/**
 * Read `<dataDir>/token`, or make it. A token file that exists but is empty or unreadable fails
 * closed: it is never replaced. Two servers that start together agree on one token, because the
 * file is published with a hard link, which never overwrites.
 */
export const bootstrapToken = (
  dataDir: string,
  generate: () => string = makeToken,
): Effect.Effect<BootstrapToken, TokenBootstrapError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(dataDir, "token");

    const readExisting = Effect.gen(function* () {
      const text = (yield* fs
        .readFileString(target)
        .pipe(
          Effect.mapError((error) => fail(`cannot read bootstrap token file: ${error}`)),
        )).trim();
      if (text === "") {
        return yield* fail(`bootstrap token file is empty: ${target}`);
      }
      return { token: text, path: target, created: false } satisfies BootstrapToken;
    });

    const present = yield* fs
      .exists(target)
      .pipe(Effect.mapError((error) => fail(`cannot check bootstrap token file: ${error}`)));
    if (present) {
      return yield* readExisting;
    }

    yield* fs
      .makeDirectory(dataDir, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((error) => fail(`cannot create data directory: ${error}`)));
    const token = generate();
    const temporary = path.join(dataDir, `.token.${randomBytes(6).toString("hex")}.tmp`);
    yield* fs
      .writeFileString(temporary, `${token}\n`, { flag: "wx", mode: 0o600 })
      .pipe(Effect.mapError((error) => fail(`cannot write bootstrap token: ${error}`)));
    const published = yield* fs.link(temporary, target).pipe(
      Effect.as(true),
      Effect.catchTag("PlatformError", (error) =>
        Predicate.isTagged(error.reason, "AlreadyExists")
          ? Effect.succeed(false)
          : Effect.fail(fail(`cannot publish bootstrap token: ${error}`)),
      ),
    );
    yield* fs.remove(temporary, { force: true }).pipe(Effect.ignore);
    if (!published) {
      return yield* readExisting;
    }
    yield* fs
      .chmod(target, 0o600)
      .pipe(Effect.mapError((error) => fail(`cannot protect bootstrap token: ${error}`)));
    return { token, path: target, created: true } satisfies BootstrapToken;
  });
