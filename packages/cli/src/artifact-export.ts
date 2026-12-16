/**
 * `pressbed artifact export` and the host of `pressbed artifact site-github`.
 *
 * Both read the server's scrubbed archive of an artifact (`GET /f/REF/archive`). `export` saves it
 * as a ZIP, or as one postplan HTML page after the public scan. `site-github` unpacks the ZIP and
 * hands the files to the `export_site_github` capability, which runs `git` and `gh` through the
 * host below. A PDF needs a browser, so the CLI does not make one.
 */
import { Effect, Layer, Result } from "effect";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { SiteGithubFailure } from "@pressbed/export-static/contracts";
import { SiteGithubHost } from "@pressbed/export-static/site-github";
import { hasGitSegment } from "@pressbed/export-static/paths";
import { readZip } from "@pressbed/export-static/zip";
import { scanPages } from "@pressbed/public-share/scanner";
import { choice, one, opts } from "./args.ts";
import {
  attempt,
  EXIT_OK,
  EXIT_USAGE,
  emitJson,
  failure,
  runCommand,
  rstripSlash,
} from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { send } from "./http.ts";

const PROG = "pressbed artifact export";

/** The server and key of this run. */
export interface ExportTarget {
  readonly baseUrl: string;
  readonly key: string;
}

const HELP = `usage: ${PROG} REF [--target zip|postplan|pdf] [--out FILE] [--json]

Save the scrubbed export of an artifact. Comments, chats, snapshots and per-user data are never
in it.

  --target zip        a static site as a ZIP (default)
  --target postplan   one HTML page, checked by the public scan before it is written
  --target pdf        not available here: save a PDF from the page in a browser
  --out FILE          where to write it (default: REF.zip or REF.html)
`;

const archiveUrl = (target: ExportTarget, ref: string, query: string): string =>
  `${rstripSlash(target.baseUrl)}/f/${encodeURIComponent(ref)}/archive${query}`;

/** The archive bytes, or the server's refusal in plain words. */
const fetchArchive = (target: ExportTarget, ref: string, query: string) =>
  send({
    url: archiveUrl(target, ref, query),
    headers: { Authorization: `Bearer ${target.key}` },
  }).pipe(
    Effect.mapError((net) => failure("network", net.message)),
    Effect.flatMap((result) =>
      result.status === 200
        ? Effect.succeed(result.body)
        : Effect.fail(
            failure(
              result.status === 404 || result.status === 403 || result.status === 401
                ? "not_found"
                : "server",
              `The server answered ${result.status}; there is nothing to export for ${ref}.`,
            ),
          ),
    ),
  );

const writeOut = (path: string, bytes: Uint8Array): Effect.Effect<void, Failure> =>
  attempt(
    () => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    },
    () => failure("write", `Cannot write ${path}.`),
  );

/** Run `pressbed artifact export ARGV`. */
export const exportMain = (
  ctx: Ctx,
  target: ExportTarget,
  argv: ReadonlyArray<string>,
): Effect.Effect<number> =>
  runCommand(
    ctx,
    PROG,
    argv,
    {
      opts: [
        ...opts("flag", "json"),
        ...opts("one", "out"),
        choice("target", ["zip", "postplan", "pdf"]),
      ],
      positionals: [{ name: "ref" }],
    },
    HELP,
    (parsed, json) =>
      Effect.gen(function* () {
        const ref = parsed.pos[0] ?? "";
        const kind = one(parsed, "target") ?? "zip";
        if (kind === "pdf") {
          ctx.err(
            `${PROG}: a PDF is drawn by a browser. Open the artifact and use Save as PDF; the CLI makes a zip or postplan export.\n`,
          );
          return EXIT_USAGE;
        }
        const postplan = kind === "postplan";
        const bytes = yield* fetchArchive(target, ref, postplan ? "?target=postplan" : "");
        if (postplan) {
          // The page is held to the same public scan as a public share, before it touches the disk.
          yield* scanPages({ [`${ref}.html`]: bytes.toString("utf8") }, { mode: "public" }).pipe(
            Effect.mapError((blocked) => failure("blocked", blocked.message)),
          );
        }
        const path = resolve(ctx.cwd, one(parsed, "out") ?? `${ref}.${postplan ? "html" : "zip"}`);
        yield* writeOut(path, bytes);
        if (json) emitJson(ctx, { ok: true, target: kind, path, bytes: bytes.length });
        else ctx.out(`Wrote ${path} (${bytes.length} bytes).\n`);
        return EXIT_OK;
      }),
  );

// --- The host of site-github ---------------------------------------------------------------------

const hostFault = (reason: "git" | "source", message: string) =>
  new SiteGithubFailure({ reason, message });

/** The first line of a tool's complaint, short, for a person to read. */
const firstLine = (text: string): string => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
};

/** Run a program with an argument list and no shell. Resolves with stdout. */
const runProgram = (
  program: "git" | "gh",
  args: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<string, SiteGithubFailure> =>
  Effect.callback<string, SiteGithubFailure>((resume) => {
    const child = spawn(program, [...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Array<Buffer> = [];
    const err: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => resume(Effect.fail(hostFault("git", `Cannot run ${program}.`))));
    child.on("close", (code) =>
      resume(
        code === 0
          ? Effect.succeed(Buffer.concat(out).toString("utf8"))
          : Effect.fail(
              hostFault(
                "git",
                `${program} ${args[0] ?? ""} failed: ${firstLine(Buffer.concat(err).toString("utf8"))}`,
              ),
            ),
      ),
    );
    return Effect.sync(() => child.kill("SIGKILL"));
  });

/** The production `SiteGithubHost`: the archive from the server, the scan, `git`, `gh` and a temp folder. */
export const siteGithubHost = (target: ExportTarget): Layer.Layer<SiteGithubHost> =>
  Layer.succeed(SiteGithubHost, {
    source: (ref) =>
      send({
        url: archiveUrl(target, ref, ""),
        headers: { Authorization: `Bearer ${target.key}` },
      }).pipe(
        Effect.mapError((net) => hostFault("source", net.message)),
        Effect.flatMap((result) =>
          result.status === 200
            ? Effect.succeed(result.body)
            : Effect.fail(hostFault("source", `The server answered ${result.status} for ${ref}.`)),
        ),
        Effect.flatMap((body) => {
          const files = readZip(body);
          return Result.isFailure(files)
            ? Effect.fail(hostFault("source", files.failure.reason))
            : Effect.succeed(files.success);
        }),
      ),
    scan: (pages) =>
      scanPages(pages, { mode: "public" }).pipe(
        Effect.asVoid,
        Effect.mapError(
          (blocked) => new SiteGithubFailure({ reason: "blocked", message: blocked.message }),
        ),
      ),
    run: runProgram,
    stage: () =>
      Effect.try({
        try: () => mkdtempSync(join(tmpdir(), "pressbed-site-")),
        catch: () => hostFault("git", "Cannot make a temp folder."),
      }),
    write: (dir, files) => {
      const root = resolve(dir);
      // `safePath` already refused these; the check stays so a write can never leave `dir`.
      if (files.some((file) => !resolve(root, file.path).startsWith(root + sep))) {
        return Effect.fail(hostFault("source", "The site has a path that leaves its root."));
      }
      // A `.git` segment would replace the clone's config or hooks: never write one.
      if (files.some((file) => hasGitSegment(file.path))) {
        return Effect.fail(hostFault("source", "The site has a path with a .git folder."));
      }
      return Effect.try({
        try: () => {
          for (const file of files) {
            const path = resolve(root, file.path);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, file.bytes);
          }
        },
        catch: () => hostFault("git", "Cannot write the site files."),
      });
    },
    remove: (dir) =>
      Effect.try({
        try: () => rmSync(dir, { recursive: true, force: true }),
        catch: () => dir,
      }).pipe(Effect.ignore),
  });
