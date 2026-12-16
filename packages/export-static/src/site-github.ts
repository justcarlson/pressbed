/**
 * `export_site_github`: publish a scrubbed static site to a branch of a GitHub repository.
 *
 * The handler holds the order of the steps and the refusals. Everything that touches the machine
 * (the artifact source, the page scan, `git`, `gh`, temp folders) sits behind `SiteGithubHost`,
 * so a test can watch every step. The steps: validate the names, fetch the files, scan the pages,
 * clone or start the branch, replace its content, commit and push. A push is never forced, and
 * nothing turns on GitHub Pages: the person decides that.
 */
import { Context, Effect, Option } from "effect";
import { implement } from "@pressbed/capability";

import { BRANCH_PATTERN, exportSiteGithub, REPO_PATTERN, SiteGithubFailure } from "./contracts.ts";
import { hasGitSegment, safePath } from "./paths.ts";
import type { ExportFile } from "./site-export.ts";

const DEFAULT_BRANCH = "gh-pages";
const DEFAULT_MESSAGE = "Publish static site";
/** Files whose text the scan reads. Other files are binary assets. */
const TEXT_FILE = /\.(?:html?|css|m?js|json|txt|svg|md|xml|csv)$/i;

export interface SiteGithubHostService {
  /** The scrubbed static files of an artifact. */
  readonly source: (ref: string) => Effect.Effect<ReadonlyArray<ExportFile>, SiteGithubFailure>;
  /** Fails with `blocked` when a page carries a credential or a private host name. */
  readonly scan: (
    pages: Readonly<Record<string, string>>,
  ) => Effect.Effect<void, SiteGithubFailure>;
  /** Run `git` or `gh`. Fails with `git` on a non-zero exit. Returns stdout. */
  readonly run: (
    program: "git" | "gh",
    args: ReadonlyArray<string>,
    cwd: string,
  ) => Effect.Effect<string, SiteGithubFailure>;
  /** Make an empty temp folder. */
  readonly stage: () => Effect.Effect<string, SiteGithubFailure>;
  /** Write files under a folder. */
  readonly write: (
    dir: string,
    files: ReadonlyArray<ExportFile>,
  ) => Effect.Effect<void, SiteGithubFailure>;
  /** Delete a temp folder. Never fails. */
  readonly remove: (dir: string) => Effect.Effect<void>;
}

export class SiteGithubHost extends Context.Service<SiteGithubHost, SiteGithubHostService>()(
  "@pressbed/export-static/SiteGithubHost",
) {}

const invalid = (message: string) => new SiteGithubFailure({ reason: "invalid", message });

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** True when the bytes are valid UTF-8 with no NUL byte: text a scan can read. */
const isPlainText = (bytes: Uint8Array): boolean => {
  if (bytes.includes(0)) return false;
  const again = encoder.encode(decoder.decode(bytes));
  return again.length === bytes.length && again.every((byte, at) => byte === bytes[at]);
};

/**
 * Every file the scan must read: the known text types, and any other file whose bytes are plain
 * UTF-8 (`config.yml`, `leak.xhtml`, an extensionless `README`). Only real binary files skip it.
 */
const textPagesOf = (files: ReadonlyArray<ExportFile>): Readonly<Record<string, string>> =>
  Object.fromEntries(
    files
      .filter((file) => TEXT_FILE.test(file.path) || isPlainText(file.bytes))
      .map((file) => [file.path, decoder.decode(file.bytes)]),
  );

const publish = Effect.fn("exportSiteGithub.publish")(function* publish(
  host: SiteGithubHostService,
  input: {
    readonly ref: string;
    readonly repo: string;
    readonly branch?: string | undefined;
    readonly message?: string | undefined;
  },
) {
  const branch = input.branch ?? DEFAULT_BRANCH;
  if (!REPO_PATTERN.test(input.repo)) {
    return yield* invalid("The repository must look like owner/name.");
  }
  if (!BRANCH_PATTERN.test(branch) || branch.includes("..") || branch.endsWith("/")) {
    return yield* invalid("The branch name is not a plain branch name.");
  }
  const message = input.message ?? DEFAULT_MESSAGE;
  if (message.trim() === "" || message.startsWith("-")) {
    return yield* invalid("The commit message must not be empty or start with a dash.");
  }

  const files = yield* host.source(input.ref);
  if (files.length === 0) {
    return yield* new SiteGithubFailure({ reason: "source", message: "The site has no files." });
  }
  if (files.some((file) => safePath(file.path) === undefined)) {
    return yield* new SiteGithubFailure({
      reason: "source",
      message: "The site has a path that leaves its root.",
    });
  }

  // A `.git` segment would overwrite the clone's own config or hooks: refuse before any step.
  if (files.some((file) => hasGitSegment(file.path))) {
    return yield* new SiteGithubFailure({
      reason: "source",
      message: "The site has a path with a .git folder.",
    });
  }

  // The scan comes before any clone or write: a blocked site never reaches git.
  yield* host.scan(textPagesOf(files));

  const dir = yield* host.stage();
  return yield* Effect.gen(function* push() {
    const git = (...args: ReadonlyArray<string>) => host.run("git", args, dir);
    const cloned = yield* host
      .run(
        "gh",
        ["repo", "clone", input.repo, dir, "--", "--branch", branch, "--single-branch"],
        dir,
      )
      .pipe(Effect.option);
    if (Option.isNone(cloned)) {
      // The branch is new: clone the default branch and start the branch with no history.
      yield* host.run("gh", ["repo", "clone", input.repo, dir], dir);
      yield* git("checkout", "--orphan", branch);
    }
    yield* git("rm", "-r", "-q", "--ignore-unmatch", "--", ".");
    yield* host.write(dir, files);
    yield* git("add", "-A");
    const pending = yield* git("status", "--porcelain");
    if (pending.trim() === "") {
      return { repo: input.repo, branch, files: files.length, committed: false };
    }
    yield* git("commit", "-q", "-m", message);
    yield* git("push", "origin", branch);
    return { repo: input.repo, branch, files: files.length, committed: true };
  }).pipe(Effect.ensuring(host.remove(dir)));
});

export const exportSiteGithubCapability = implement(exportSiteGithub, (input) =>
  Effect.gen(function* run() {
    const host = yield* SiteGithubHost;
    return yield* publish(host, input);
  }),
);
