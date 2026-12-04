/**
 * Draft file I/O. Ports `_atomic_write_text`, `_write_page_object`, `_read_page_object`,
 * `_read_legacy_version`, `_verify_rebase_object` and `_read_search_file` from `tailplan_server.py`.
 *
 * Writes go to a temp file in the target folder (mode 0600), are fsynced, renamed over the target,
 * and the parent folder is fsynced. A version file is written once and never changed.
 */
import { Effect, Predicate } from "effect";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { MAX_HTML_BYTES } from "@pressbed/core/schemas";
import { StorageError } from "./errors.ts";
import { sha256Text } from "./util.ts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const attempt = <A>(run: () => A, message: string): Effect.Effect<A, StorageError> =>
  Effect.try({ try: run, catch: () => new StorageError({ message }) });

const quietly = <A>(run: () => A): Effect.Effect<void> =>
  Effect.try({ try: run, catch: () => undefined }).pipe(Effect.ignore);

const isInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();

/** Make a folder (and parents) with mode 0700, like `mkdir(mode=0o700)` plus `chmod`. */
export const ensurePrivateDir = (path: string): Effect.Effect<void, StorageError> =>
  attempt(() => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }, "Data directory is not writable.");

export const chmodPrivateFile = (path: string): Effect.Effect<void> =>
  quietly(() => chmodSync(path, 0o600));

const WRITE_FAILED = "Draft file could not be written.";

/** Write text through a temp file in the same folder, then rename it over `path`. */
export const atomicWriteText = (path: string, text: string): Effect.Effect<void, StorageError> =>
  atomicWriteBytes(path, Buffer.from(text, "utf8"));

const writeAll = (fd: number, body: Uint8Array): void => {
  fchmodSync(fd, 0o600);
  let offset = 0;
  while (offset < body.length) {
    offset += writeSync(fd, body, offset);
  }
  fsyncSync(fd);
};

/** Write `body` to a new temp file next to `path` and return the temp path. */
const stageTemp = (path: string, body: Uint8Array): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    yield* Effect.acquireUseRelease(
      attempt(
        () => openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600),
        WRITE_FAILED,
      ),
      (fd) => attempt(() => writeAll(fd, body), WRITE_FAILED),
      (fd) => quietly(() => closeSync(fd)),
    ).pipe(Effect.tapError(() => quietly(() => unlinkSync(tmp))));
    return tmp;
  });

const syncFolder = (dir: string): Effect.Effect<void, StorageError> =>
  Effect.acquireUseRelease(
    attempt(() => openSync(dir, constants.O_RDONLY), WRITE_FAILED),
    (fd) => attempt(() => fsyncSync(fd), WRITE_FAILED),
    (fd) => quietly(() => closeSync(fd)),
  );

/** Write bytes through a temp file in the same folder, then rename it over `path`. */
export const atomicWriteBytes = (
  path: string,
  body: Uint8Array,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const tmp = yield* stageTemp(path, body);
    yield* attempt(() => renameSync(tmp, path), WRITE_FAILED).pipe(
      Effect.tapError(() => quietly(() => unlinkSync(tmp))),
    );
    yield* syncFolder(dirname(path));
  });

const errnoCode = (error: unknown): string | undefined =>
  Predicate.hasProperty(error, "code") && typeof error.code === "string" ? error.code : undefined;

/** Errors that mean "this folder cannot hard-link", not "the target exists". */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EACCES"]);

const sameContent = (path: string, body: Uint8Array): Effect.Effect<boolean> =>
  Effect.try({ try: () => readFileSync(path), catch: () => undefined }).pipe(
    Effect.match({
      onFailure: () => false,
      onSuccess: (existing) => Buffer.from(body).equals(existing),
    }),
  );

/**
 * Create `path` with `body` unless a file is already there; never replace one. The bytes go through a
 * temp file, then a hard link publishes them: the link fails with `EEXIST` when the target exists,
 * so a reader never sees a part-written file and a concurrent writer is never overwritten. A folder
 * that cannot hard-link falls back to an exclusive create. `true` when `path` now holds `body`
 * (created here, or already identical); `false` when a different file is in the way.
 */
export const createFileExclusive = (
  path: string,
  body: Uint8Array,
): Effect.Effect<boolean, StorageError> =>
  Effect.gen(function* () {
    const tmp = yield* stageTemp(path, body);
    const published = yield* Effect.try({
      try: () => {
        linkSync(tmp, path);
        return true;
      },
      catch: errnoCode,
    }).pipe(
      Effect.catch((code) =>
        code === "EEXIST"
          ? Effect.succeed(false)
          : code !== undefined && NO_HARD_LINKS.has(code)
            ? exclusiveCopy(path, body)
            : Effect.fail(new StorageError({ message: WRITE_FAILED })),
      ),
      Effect.ensuring(quietly(() => unlinkSync(tmp))),
    );
    if (!published) {
      return yield* sameContent(path, body);
    }
    yield* syncFolder(dirname(path));
    return true;
  });

/** The fallback for a folder without hard links: an exclusive create written in place. */
const exclusiveCopy = (path: string, body: Uint8Array): Effect.Effect<boolean, StorageError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600),
      catch: errnoCode,
    }).pipe(
      Effect.map((fd): number | undefined => fd),
      Effect.catch((code) =>
        code === "EEXIST"
          ? Effect.succeed(undefined)
          : Effect.fail(new StorageError({ message: WRITE_FAILED })),
      ),
    ),
    (fd) =>
      fd === undefined
        ? Effect.succeed(false)
        : attempt(() => writeAll(fd, body), WRITE_FAILED).pipe(
            Effect.as(true),
            Effect.tapError(() => quietly(() => unlinkSync(path))),
          ),
    (fd) => (fd === undefined ? Effect.void : quietly(() => closeSync(fd))),
  );

/** The file of one page of one version. `index.html` is `v<N>.html`; others sit in `v<N>/`. */
export const pageObjectPath = (
  draftsDir: string,
  draftId: string,
  version: number,
  pagePath: string,
): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    if (pagePath === "index.html") {
      return join(draftsDir, draftId, `v${version}.html`);
    }
    const base = resolve(join(draftsDir, draftId, `v${version}`));
    const target = resolve(base, pagePath);
    if (!isInside(target, base) || target === base) {
      return yield* new StorageError({ message: "Draft page path escapes storage root." });
    }
    return target;
  });

/** Write one object file, making its folder first. */
export const writeObjectFile = (
  target: string,
  content: Uint8Array | string,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    yield* attempt(
      () => mkdirSync(dirname(target), { recursive: true, mode: 0o700 }),
      WRITE_FAILED,
    );
    yield* atomicWriteBytes(
      target,
      typeof content === "string" ? Buffer.from(content, "utf8") : content,
    );
  });

/** Remove one object file. Succeeds when it is already gone. */
export const removeObjectFile = (target: string): Effect.Effect<void, StorageError> =>
  attempt(() => rmSync(target, { force: true }), WRITE_FAILED);

/** Create one object file unless it exists, making its folder first. See `createFileExclusive`. */
export const createObjectFile = (
  target: string,
  content: Uint8Array | string,
): Effect.Effect<boolean, StorageError> =>
  Effect.gen(function* () {
    yield* attempt(
      () => mkdirSync(dirname(target), { recursive: true, mode: 0o700 }),
      WRITE_FAILED,
    );
    return yield* createFileExclusive(
      target,
      typeof content === "string" ? Buffer.from(content, "utf8") : content,
    );
  });

/** Write one page object and return its path. */
export const writePageObject = (
  draftsDir: string,
  draftId: string,
  version: number,
  pagePath: string,
  content: string,
): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    const target = yield* pageObjectPath(draftsDir, draftId, version, pagePath);
    yield* writeObjectFile(target, content);
    return target;
  });

/** Every regular, non-link file under the drafts folder: relative POSIX path and size. */
export const walkObjectFiles = (
  draftsDir: string,
): Effect.Effect<
  ReadonlyArray<{ readonly relative: string; readonly size: number }>,
  StorageError
> =>
  attempt(() => {
    const found: Array<{ relative: string; size: number }> = [];
    const visit = (dir: string, prefix: string): void => {
      for (const name of readdirSync(dir).sort()) {
        if (name.startsWith(".")) {
          continue;
        }
        const path = join(dir, name);
        const info = lstatSync(path);
        const relative = prefix === "" ? name : `${prefix}/${name}`;
        if (info.isSymbolicLink()) {
          continue;
        }
        if (info.isDirectory()) {
          visit(path, relative);
        } else if (info.isFile()) {
          found.push({ relative, size: info.size });
        }
      }
    };
    visit(draftsDir, "");
    return found;
  }, "Draft storage could not be listed.");

/** Read the raw bytes of one object file that lies inside the drafts folder. */
export const readObjectBytes = (
  draftsDir: string,
  path: string,
): Effect.Effect<Uint8Array, StorageError> =>
  Effect.gen(function* () {
    const bytes = yield* attempt(() => {
      if (isLink(path)) {
        return undefined;
      }
      const resolved = realpathSync(path);
      if (!isInside(resolved, realpathSync(draftsDir)) || !statSync(resolved).isFile()) {
        return undefined;
      }
      return new Uint8Array(readFileSync(resolved));
    }, "Recorded draft object is unavailable or unreadable.");
    if (bytes === undefined) {
      return yield* new StorageError({ message: "Recorded draft object path is invalid." });
    }
    return bytes;
  });

/** Read a recorded page object. It must lie in the drafts folder and match its checksum. */
export const readPageObject = (
  draftsDir: string,
  path: string,
  expectedSha256: string,
): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    const text = yield* attempt(() => {
      if (isLink(path)) {
        return undefined;
      }
      const resolved = realpathSync(path);
      if (!isInside(resolved, realpathSync(draftsDir)) || !statSync(resolved).isFile()) {
        return undefined;
      }
      return decoder.decode(readFileSync(resolved));
    }, "Recorded draft object is unavailable or unreadable.");
    if (text === undefined) {
      return yield* new StorageError({ message: "Recorded draft object path is invalid." });
    }
    if (sha256Text(text) !== expectedSha256) {
      return yield* new StorageError({
        message: "Recorded draft object checksum does not match metadata.",
      });
    }
    return text;
  });

/** Read a historical `v<N>.html` that has no version record. */
export const readLegacyVersion = (
  draftsDir: string,
  path: string,
): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    const text = yield* attempt(() => {
      if (isLink(path)) {
        return undefined;
      }
      const resolved = realpathSync(path);
      const info = statSync(resolved);
      if (
        !isInside(resolved, realpathSync(draftsDir)) ||
        !info.isFile() ||
        info.size > MAX_HTML_BYTES
      ) {
        return undefined;
      }
      return decoder.decode(readFileSync(resolved));
    }, "Historical draft object is unavailable.");
    if (text === undefined) {
      return yield* new StorageError({ message: "Historical draft object path is invalid." });
    }
    return text;
  });

type RebaseRead = "path" | "size" | "changed" | { readonly payload: Buffer; readonly doc: string };

const readRebaseFd = (fd: number): RebaseRead => {
  const info = fstatSync(fd);
  if (!info.isFile()) {
    return "path";
  }
  if (info.size > MAX_HTML_BYTES) {
    return "size";
  }
  const buffer = Buffer.alloc(MAX_HTML_BYTES + 1);
  let total = 0;
  while (total < buffer.length) {
    const count = readSync(fd, buffer, total, buffer.length - total, null);
    if (count === 0) {
      break;
    }
    total += count;
  }
  if (total !== info.size) {
    return "changed";
  }
  const payload = buffer.subarray(0, total);
  return { payload, doc: decoder.decode(payload) };
};

/**
 * Check the object a rebased path will point at: a regular file inside the drafts folder, within
 * the size limit, valid UTF-8, with the recorded checksum and a valid HTML schema.
 */
export const verifyRebaseObject = (
  draftsDir: string,
  path: string,
  expectedSha256: unknown,
  isValidHtml: (doc: string) => boolean,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const unreadable = "Canonical draft object is unavailable or unreadable.";
    const inside = yield* attempt(
      () => !isLink(path) && isInside(realpathSync(path), realpathSync(draftsDir)),
      unreadable,
    );
    if (!inside) {
      return yield* new StorageError({ message: "Canonical draft object path is invalid." });
    }
    const read = yield* Effect.acquireUseRelease(
      attempt(() => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW), unreadable),
      (fd) => attempt(() => readRebaseFd(fd), unreadable),
      (fd) => quietly(() => closeSync(fd)),
    );
    if (read === "path") {
      return yield* new StorageError({ message: "Canonical draft object path is invalid." });
    }
    if (read === "size") {
      return yield* new StorageError({ message: "Canonical draft object size is invalid." });
    }
    if (read === "changed") {
      return yield* new StorageError({
        message: "Canonical draft object size changed while reading.",
      });
    }
    if (createHash("sha256").update(read.payload).digest("hex") !== expectedSha256) {
      return yield* new StorageError({
        message: "Canonical draft object checksum does not match metadata.",
      });
    }
    if (!isValidHtml(read.doc)) {
      return yield* new StorageError({
        message: "Canonical draft object has an invalid HTML schema.",
      });
    }
  });

/** Read one stored page inside `root` for the search index. Any problem gives an empty text. */
export const readSearchFile = (path: string, root: string): Effect.Effect<string> =>
  Effect.try({
    try: () => {
      if (isLink(path)) {
        return "";
      }
      const resolved = realpathSync(path);
      const info = statSync(resolved);
      if (!isInside(resolved, root) || !info.isFile() || info.size > MAX_HTML_BYTES) {
        return "";
      }
      return decoder.decode(readFileSync(resolved));
    },
    catch: () => "",
  }).pipe(Effect.orElseSucceed(() => ""));

/** The real path of a draft folder that is not a symlink and lies inside the drafts folder. */
export const draftRoot = (draftsDir: string, draftId: string): Effect.Effect<string | undefined> =>
  Effect.try({
    try: () => {
      const dir = join(draftsDir, draftId);
      if (isLink(dir)) {
        return undefined;
      }
      const root = realpathSync(dir);
      return isInside(root, realpathSync(draftsDir)) ? root : undefined;
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));

/** True when `path` is a regular file that is not a symlink. */
export const isRegularFile = (path: string): Effect.Effect<boolean> =>
  Effect.try({
    try: () => {
      const info = lstatSync(path);
      return info.isFile() && !info.isSymbolicLink();
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));

/** Write and remove a probe file, to prove the data folder takes writes. */
export const probeWritable = (root: string): Effect.Effect<boolean> =>
  Effect.try({
    try: () => {
      const probe = join(root, `.ready-${randomBytes(8).toString("hex")}`);
      closeSync(openSync(probe, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
      unlinkSync(probe);
      return true;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));

/** True when the path exists (symlinks followed), like `Path.exists()`. */
export const pathExists = (path: string): Effect.Effect<boolean> =>
  Effect.try({ try: () => statSync(path) !== undefined, catch: () => false }).pipe(
    Effect.orElseSucceed(() => false),
  );

const LEGACY_VERSION_RE = /^v([1-9][0-9]{0,8})\.html$/u;

/** The `v<N>.html` entries of one draft folder, as `glob("v*.html")` finds them. */
export const listLegacyVersionFiles = (
  folder: string,
): Effect.Effect<ReadonlyArray<{ readonly number: number; readonly path: string }>> =>
  Effect.try({
    try: () =>
      readdirSync(folder)
        .sort()
        .flatMap((name) => {
          const match = LEGACY_VERSION_RE.exec(name);
          return match === null ? [] : [{ number: Number(match[1]), path: join(folder, name) }];
        }),
    catch: () => [] as Array<{ readonly number: number; readonly path: string }>,
  }).pipe(Effect.orElseSucceed(() => []));

/** Modification time of a file in milliseconds, or `undefined`. */
export const mtimeMillis = (path: string): Effect.Effect<number | undefined> =>
  Effect.try({ try: () => statSync(path).mtimeMs, catch: () => undefined }).pipe(
    Effect.orElseSucceed(() => undefined),
  );
