/**
 * `pressbed worker`: claim ingest jobs from the server, run each step with local tools, and report.
 * `pressbed reindex REF`: queue the whole pipeline again for one draft.
 *
 * The worker needs no dependency beyond Node. Every tool it uses is optional: a step whose tool is
 * missing is reported as skipped, and the pipeline goes on. A lease is kept alive by heartbeats;
 * when the server says that the lease is gone, the step stops and nothing is reported.
 */
import { Effect, Option, Schema } from "effect";
import { createReadStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { flag, one, opts } from "./args.ts";
import type { ArgSpec, Parsed } from "./args.ts";
import {
  EXIT_OK,
  EXIT_USAGE,
  NetError,
  configFailure,
  emitJson,
  envVar,
  expandUser,
  failure,
  jsonOf,
  listOf,
  parseDraftRef,
  recOf,
  rstripSlash,
  runCommand,
  strOf,
  tryOption,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { bodyText, download, send, sendJson } from "./http.ts";
import { makeRequest } from "./manage.ts";
import { baseUrlFor, lookupApiKey } from "./state.ts";
import {
  indexStep,
  probe,
  splitArgv,
  StepError,
  summary,
  thumb,
  transcript,
} from "./worker-media.ts";
import type {
  DerivativeKind,
  Job,
  Outcome,
  Processor,
  Work,
  WorkerConfig,
} from "./worker-media.ts";
import { siteShot } from "./worker-shot.ts";

export const WORKER_USAGE = `usage: pressbed worker [options]
Claim ingest jobs from the server and run them with local tools. A missing tool skips its step.
  --once             handle the jobs that are ready, then stop
  --concurrency N    jobs at one time, 1 to 8 (default 2)
  --poll-ms N        wait between empty claims, 200 to 300000 (default 5000)
  --base-url URL --token-file PATH --allow-insecure-http --json
Tools and endpoints come from the PRESSBED_WORKER_* variables. See docs/deploy.md.
`;

export const REINDEX_USAGE = `usage: pressbed reindex REF [options]
       pressbed reindex --heroes [--force] [--limit N] [options]
Run the whole ingest pipeline again for one draft. REF is a draft ID, a custom URL name or a draft URL.
With --heroes (or --all), stamp card images on stored drafts instead. This needs an admin key.
  --force            read every draft again, not only the ones not yet read
  --limit N          read at most N drafts in this run
  --base-url URL --allow-insecure-http --json
`;

export const WORKER_SPEC: ArgSpec = {
  opts: [
    { names: ["--base-url", "--api-url"], kind: "one" },
    ...opts("flag", "json", "once", "allow-insecure-http"),
    ...opts("one", "concurrency", "poll-ms", "token-file"),
  ],
  positionals: [],
};

export const REINDEX_SPEC: ArgSpec = {
  opts: [
    { names: ["--base-url", "--api-url"], kind: "one" },
    ...opts("flag", "json", "allow-insecure-http", "heroes", "all", "force"),
    ...opts("one", "limit"),
  ],
  positionals: [{ name: "ref" }],
};

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_POLL_MS = 5000;
const DEFAULT_HEARTBEAT_MS = 60_000;
/** One job, all steps of its kind, may not run longer than this. */
const JOB_TIMEOUT_MS = 45 * 60 * 1000;
const MAX_BACKOFF_MS = 60_000;
const API_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const SOURCE_TIMEOUT_MS = 30 * 60 * 1000;
const CHROMIUM_NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
const WORKER_ID_UNSAFE = /[^A-Za-z0-9._:@-]/gu;

/** The server no longer holds this job for this worker. */
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {
  message: Schema.String,
}) {}

// --- Settings ------------------------------------------------------------------------------------

interface Settings {
  readonly config: WorkerConfig;
  readonly workerId: string;
  readonly concurrency: number;
  readonly pollMs: number;
  readonly heartbeatMs: number;
}

const intSetting = (
  label: string,
  text: string | undefined,
  fallback: number,
  min: number,
  max: number,
): Effect.Effect<number, Failure> => {
  if (text === undefined || text === "") return Effect.succeed(fallback);
  if (!/^\d+$/u.test(text)) {
    return Effect.fail(configFailure(`${label} must be a whole number.`, EXIT_USAGE));
  }
  const value = Number.parseInt(text, 10);
  return value < min || value > max
    ? Effect.fail(configFailure(`${label} must be from ${min} to ${max}.`, EXIT_USAGE))
    : Effect.succeed(value);
};

/** The environment of child tools: everything but the Pressbed variables, which hold secrets. */
const toolEnvOf = (env: Ctx["env"]): Readonly<Record<string, string>> => {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !/^(?:PRESSBED|TAILPLAN)_/u.test(name)) kept[name] = value;
  }
  return kept;
};

const optional = (text: string): string | undefined => (text === "" ? undefined : text);

const loadSettings = (ctx: Ctx, parsed: Parsed): Effect.Effect<Settings, Failure> =>
  Effect.gen(function* () {
    const concurrency = yield* intSetting(
      "--concurrency",
      one(parsed, "concurrency") ?? (yield* envVar(ctx, "WORKER_CONCURRENCY")),
      DEFAULT_CONCURRENCY,
      1,
      8,
    );
    const pollMs = yield* intSetting(
      "--poll-ms",
      one(parsed, "poll-ms") ?? (yield* envVar(ctx, "WORKER_POLL_MS")),
      DEFAULT_POLL_MS,
      200,
      300_000,
    );
    const heartbeatMs = yield* intSetting(
      "PRESSBED_WORKER_HEARTBEAT_MS",
      yield* envVar(ctx, "WORKER_HEARTBEAT_MS"),
      DEFAULT_HEARTBEAT_MS,
      200,
      120_000,
    );
    const chromium = yield* envVar(ctx, "WORKER_CHROMIUM");
    const commandText = yield* envVar(ctx, "WORKER_TRANSCRIBE_CMD");
    const transcribeCmd = commandText === "" ? undefined : splitArgv(commandText);
    if (commandText !== "" && (transcribeCmd === undefined || transcribeCmd.length === 0)) {
      return yield* configFailure(
        "PRESSBED_WORKER_TRANSCRIBE_CMD is not a valid command.",
        EXIT_USAGE,
      );
    }
    const id = yield* envVar(ctx, "WORKER_ID", `${hostname()}-${process.pid}`);
    const workerId = id.replace(WORKER_ID_UNSAFE, "-").slice(0, 64) || "worker";
    const config: WorkerConfig = {
      ffmpeg: (yield* envVar(ctx, "WORKER_FFMPEG")) || "ffmpeg",
      ffprobe: (yield* envVar(ctx, "WORKER_FFPROBE")) || "ffprobe",
      chromium: chromium === "" ? CHROMIUM_NAMES : [chromium],
      transcribeCmd,
      transcribeUrl: optional(yield* envVar(ctx, "WORKER_TRANSCRIBE_URL")),
      transcribeModel: (yield* envVar(ctx, "WORKER_TRANSCRIBE_MODEL")) || "whisper-1",
      transcribeKey: optional(yield* envVar(ctx, "WORKER_TRANSCRIBE_API_KEY")),
      llmBase: optional(yield* envVar(ctx, "WORKER_LLM_BASE_URL")),
      llmModel: optional(yield* envVar(ctx, "WORKER_LLM_MODEL")),
      llmKey: optional(yield* envVar(ctx, "WORKER_LLM_API_KEY")),
      toolEnv: toolEnvOf(ctx.env),
    };
    return { config, workerId, concurrency, pollMs, heartbeatMs };
  });

// --- The server API ------------------------------------------------------------------------------

interface Api {
  readonly base: string;
  readonly token: string;
  readonly workerId: string;
}

interface Answer {
  readonly status: number;
  readonly body: Rec;
}

const call = (api: Api, path: string, payload: Rec): Effect.Effect<Answer, NetError> =>
  sendJson(`${api.base}${path}`, {
    method: "POST",
    token: api.token,
    payload,
    timeoutMs: API_TIMEOUT_MS,
    maxBytes: 4 * 1024 * 1024,
  }).pipe(Effect.map((reply) => ({ status: reply.status, body: recOf(jsonOf(bodyText(reply))) })));

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const jobOf = (item: unknown): Option.Option<Job> => {
  const raw = recOf(item);
  const jobId = strOf(raw["jobId"]);
  const draftId = strOf(raw["draftId"]);
  const step = strOf(raw["step"]);
  const kind = strOf(raw["kind"]);
  const sourceUrl = strOf(raw["sourceUrl"]);
  const version = numberOf(raw["version"]);
  if (
    jobId === undefined ||
    draftId === undefined ||
    step === undefined ||
    kind === undefined ||
    sourceUrl === undefined ||
    !sourceUrl.startsWith("/") ||
    version === undefined
  ) {
    return Option.none();
  }
  return Option.some({
    jobId,
    draftId,
    version,
    step,
    kind,
    title: strOf(raw["title"]),
    filename: strOf(raw["filename"]),
    mimeType: strOf(raw["mimeType"]),
    sizeBytes: numberOf(raw["sizeBytes"]),
    mediaMeta: recOf(raw["mediaMeta"]),
    transcript: strOf(raw["transcript"]),
    siteUrl: strOf(raw["siteUrl"]),
    sourceUrl,
  });
};

/** Ask for up to `limit` jobs. A server fault is a network failure; the loop waits and asks again. */
const claim = (api: Api, limit: number): Effect.Effect<ReadonlyArray<Job>, Failure> =>
  call(api, "/api/ingest/claim", { workerId: api.workerId, limit }).pipe(
    Effect.mapError((problem) => failure("network", `The claim failed: ${problem.message}`)),
    Effect.flatMap((answer) => {
      if (answer.status === 200) {
        const jobs = listOf(answer.body["jobs"]).flatMap((item) => Option.toArray(jobOf(item)));
        return Effect.succeed(jobs);
      }
      const detail = strOf(answer.body["error"]) ?? `status ${answer.status}`;
      if (answer.status >= 500 || answer.status === 429) {
        return Effect.fail(failure("network", `The server is not ready: ${detail}`));
      }
      return Effect.fail(
        failure("auth", `The server refused the claim: ${detail}`, { status: answer.status }),
      );
    }),
  );

const heartbeat = (api: Api, job: Job): Effect.Effect<void, LeaseLost> =>
  call(api, "/api/ingest/heartbeat", { jobId: job.jobId, workerId: api.workerId }).pipe(
    Effect.flatMap((answer) =>
      answer.status === 404 || answer.status === 409
        ? Effect.fail(new LeaseLost({ message: "The lease is gone" }))
        : Effect.void,
    ),
    // A network fault or a server fault is not a lost lease. The next beat tries again.
    Effect.catchTag("NetError", () => Effect.void),
  );

/** Report the outcome. A network fault is retried twice; a 404 or 409 is a lost lease. */
const complete = (
  api: Api,
  job: Job,
  outcome: Outcome,
): Effect.Effect<void, LeaseLost | NetError> => {
  const attempt: Effect.Effect<void, LeaseLost | NetError> = call(api, "/api/ingest/complete", {
    jobId: job.jobId,
    workerId: api.workerId,
    status: outcome.status,
    ...(outcome.error === undefined ? {} : { error: outcome.error.slice(0, 500) }),
    ...(outcome.mediaMeta === undefined ? {} : { mediaMeta: outcome.mediaMeta }),
    ...(outcome.transcript === undefined ? {} : { transcript: outcome.transcript }),
    ...(outcome.autoSummary === undefined ? {} : { autoSummary: outcome.autoSummary }),
    ...(outcome.filenames === undefined ? {} : { filenames: outcome.filenames }),
  }).pipe(
    Effect.flatMap((answer): Effect.Effect<void, LeaseLost | NetError> => {
      if (answer.status === 404 || answer.status === 409) {
        return Effect.fail(new LeaseLost({ message: "The lease is gone" }));
      }
      return answer.status >= 300
        ? Effect.fail(
            new NetError({ message: `The server answered ${answer.status} to the report` }),
          )
        : Effect.void;
    }),
  );
  const again = (left: number): Effect.Effect<void, LeaseLost | NetError> =>
    attempt.pipe(
      Effect.catchTag("NetError", (problem) =>
        left <= 0
          ? Effect.fail(problem)
          : Effect.sleep(1000).pipe(Effect.andThen(Effect.suspend(() => again(left - 1)))),
      ),
    );
  return again(2);
};

// --- One job -------------------------------------------------------------------------------------

const PROCESSORS: Readonly<Record<string, Processor>> = {
  probe,
  thumb,
  site_shot: siteShot,
  transcript,
  summary,
  index: indexStep,
};

const authHeader = (api: Api): Readonly<Record<string, string>> => ({
  Authorization: `Bearer ${api.token}`,
});

const fetchSourceOf =
  (api: Api, job: Job): Work["fetchSource"] =>
  (file, path) =>
    Effect.gen(function* () {
      tryOption(() => rmSync(file, { force: true }));
      const query = path === undefined ? "" : `?path=${encodeURIComponent(path)}`;
      const got = yield* download(
        `${api.base}${job.sourceUrl}${query}`,
        authHeader(api),
        file,
        SOURCE_TIMEOUT_MS,
      ).pipe(
        Effect.mapError(
          (problem) =>
            new StepError({ message: `The source could not be fetched: ${problem.message}` }),
        ),
      );
      if (got.status !== 200) {
        return yield* new StepError({
          message: `The source could not be fetched (status ${got.status})`,
        });
      }
    });

const uploadOf =
  (api: Api, job: Job): Work["upload"] =>
  (kind: DerivativeKind, file, mimeType, size) =>
    Effect.gen(function* () {
      const bytes = Option.getOrUndefined(tryOption(() => statSync(file).size));
      if (bytes === undefined || bytes === 0)
        return yield* new StepError({ message: "The derivative file is empty" });
      const reply = yield* Effect.suspend(() =>
        send({
          url: `${api.base}/api/ingest/derivatives/${encodeURIComponent(job.draftId)}/${kind}`,
          method: "PUT",
          headers: {
            ...authHeader(api),
            "Content-Type": mimeType,
            "Content-Length": String(bytes),
            "X-Pressbed-Job": job.jobId,
            "X-Pressbed-Worker": api.workerId,
            ...(size === undefined
              ? {}
              : {
                  "X-Pressbed-Width": String(size.width),
                  "X-Pressbed-Height": String(size.height),
                }),
          },
          stream: createReadStream(file),
          timeoutMs: UPLOAD_TIMEOUT_MS,
          maxBytes: 1024 * 1024,
        }),
      ).pipe(
        Effect.mapError(
          (problem) => new StepError({ message: `The ${kind} upload failed: ${problem.message}` }),
        ),
      );
      if (reply.status >= 300) {
        const detail = strOf(recOf(jsonOf(bodyText(reply)))["error"]) ?? `status ${reply.status}`;
        return yield* new StepError({ message: `The server refused the ${kind}: ${detail}` });
      }
    });

type Result = "done" | "skipped" | "failed" | "lost";

const fail = (error: string): Outcome => ({ status: "failed", error });

const heartbeats = (api: Api, job: Job, everyMs: number): Effect.Effect<never, LeaseLost> =>
  Effect.forever(Effect.sleep(everyMs).pipe(Effect.andThen(heartbeat(api, job))));

const runStep = (work: Work): Effect.Effect<Outcome> => {
  const processor = PROCESSORS[work.job.step];
  if (processor === undefined) {
    return Effect.succeed({ status: "skipped", error: `This worker has no step ${work.job.step}` });
  }
  return processor(work).pipe(
    Effect.catchTag("StepError", (problem) => Effect.succeed(fail(problem.message))),
    Effect.catchDefect(() => Effect.succeed(fail("The step stopped without a reason"))),
    Effect.timeoutOrElse({
      duration: JOB_TIMEOUT_MS,
      orElse: () => Effect.succeed(fail("The step ran too long")),
    }),
  );
};

const processJob = (ctx: Ctx, api: Api, settings: Settings, job: Job): Effect.Effect<Result> =>
  Effect.acquireUseRelease(
    Effect.sync(() => tryOption(() => mkdtempSync(join(tmpdir(), "pressbed-worker-")))),
    (made) =>
      Effect.gen(function* () {
        if (Option.isNone(made)) {
          ctx.err(`worker: ${job.step} ${job.jobId}: no temp folder\n`);
          return "lost" satisfies Result;
        }
        const work: Work = {
          config: settings.config,
          job,
          dir: made.value,
          fetchSource: fetchSourceOf(api, job),
          upload: uploadOf(api, job),
        };
        const outcome = yield* runStep(work).pipe(
          Effect.raceFirst(heartbeats(api, job, settings.heartbeatMs)),
          Effect.catchTag("LeaseLost", () => Effect.succeed(undefined)),
        );
        if (outcome === undefined) {
          ctx.err(`worker: ${job.step} ${job.jobId}: lease lost, step dropped\n`);
          return "lost" satisfies Result;
        }
        const reported = yield* complete(api, job, outcome).pipe(
          Effect.as(true),
          Effect.catchTag("LeaseLost", () => Effect.succeed(false)),
          Effect.catchTag("NetError", (problem) => {
            ctx.err(`worker: ${job.step} ${job.jobId}: report failed: ${problem.message}\n`);
            return Effect.succeed(false);
          }),
        );
        if (!reported) return "lost" satisfies Result;
        ctx.err(
          `worker: ${job.step} ${job.jobId}: ${outcome.status}${
            outcome.error === undefined ? "" : ` (${outcome.error})`
          }\n`,
        );
        return outcome.status;
      }),
    (made) =>
      Effect.sync(() => {
        if (Option.isSome(made))
          tryOption(() => rmSync(made.value, { recursive: true, force: true }));
      }),
  );

// --- The loop ------------------------------------------------------------------------------------

interface Tally {
  readonly processed: number;
  readonly done: number;
  readonly skipped: number;
  readonly failed: number;
  readonly lost: number;
}

const EMPTY: Tally = { processed: 0, done: 0, skipped: 0, failed: 0, lost: 0 };

const add = (tally: Tally, result: Result): Tally => ({
  ...tally,
  processed: tally.processed + 1,
  [result]: tally[result] + 1,
});

const loop = (
  ctx: Ctx,
  api: Api,
  settings: Settings,
  once: boolean,
  tally: { current: Tally },
): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    let backoff = settings.pollMs;
    let running = true;
    while (running) {
      const jobs = yield* claim(api, settings.concurrency).pipe(
        Effect.catchIf(
          (problem) => !once && problem.category === "network",
          (problem) => {
            ctx.err(`worker: ${problem.message}; waiting ${backoff} ms\n`);
            const wait = backoff;
            backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
            return Effect.sleep(wait).pipe(Effect.as([] as ReadonlyArray<Job>));
          },
        ),
      );
      if (jobs.length === 0) {
        if (once) running = false;
        else yield* Effect.sleep(settings.pollMs);
        continue;
      }
      backoff = settings.pollMs;
      const results = yield* Effect.forEach(jobs, (job) => processJob(ctx, api, settings, job), {
        concurrency: settings.concurrency,
      });
      for (const result of results) tally.current = add(tally.current, result);
    }
  });

/** Resolve on the first SIGINT or SIGTERM. The effect is interrupted to drop the handlers. */
const stopSignal: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const stop = (): void => resume(Effect.void);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return Effect.sync(() => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  });
});

const workerCommand = (ctx: Ctx, parsed: Parsed, json: boolean): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    const once = flag(parsed, "once");
    const settings = yield* loadSettings(ctx, parsed);
    const base = rstripSlash(
      yield* baseUrlFor(ctx, one(parsed, "base-url"), flag(parsed, "allow-insecure-http")),
    );
    const tokenPath = one(parsed, "token-file");
    const token = yield* lookupApiKey(ctx, base, {
      tokenPath: tokenPath === undefined ? undefined : expandUser(ctx, tokenPath),
    });
    const api: Api = { base, token, workerId: settings.workerId };
    const tally = { current: EMPTY };
    ctx.err(
      `worker: ${settings.workerId} up, ${settings.concurrency} at a time${once ? ", once" : ""}\n`,
    );
    const interrupted = yield* Effect.raceFirst(
      loop(ctx, api, settings, once, tally).pipe(Effect.as(false)),
      stopSignal.pipe(Effect.as(true)),
    );
    const found = tally.current;
    if (json) emitJson(ctx, { ok: true, stopped: interrupted, ...found });
    else {
      ctx.out(
        `Handled ${found.processed} step${found.processed === 1 ? "" : "s"}: ${found.done} done, ${found.skipped} skipped, ${found.failed} failed, ${found.lost} lost.\n`,
      );
    }
    return EXIT_OK;
  });

export const workerMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> =>
  runCommand(ctx, "pressbed worker", argv, WORKER_SPEC, WORKER_USAGE, (parsed, json) =>
    workerCommand(ctx, parsed, json),
  );

// --- reindex -------------------------------------------------------------------------------------

/** `pressbed reindex --heroes`: ask the server to stamp card images on stored drafts. */
const reindexHeroes = (
  ctx: Ctx,
  parsed: Parsed,
  json: boolean,
  base: string,
): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    const text = one(parsed, "limit");
    const limit =
      text === undefined ? undefined : yield* intSetting("--limit", text, 1, 1, 1_000_000);
    const reply = yield* makeRequest(
      ctx,
      base,
    )({
      path: "/api/admin/reindex-heroes",
      method: "POST",
      payload: {
        ...(flag(parsed, "force") ? { force: true } : {}),
        ...(limit === undefined ? {} : { limit }),
      },
    }).pipe(
      Effect.catchTag("NetError", (problem) =>
        Effect.fail(failure("network", `Request failed: ${problem.message}`)),
      ),
    );
    if (json) {
      emitJson(ctx, reply);
    } else {
      const count = (name: string): number => Number(reply[name] ?? 0);
      ctx.out(
        `Scanned ${count("scanned")} drafts: ${count("updated")} updated, ${count("skipped")} skipped, ${count("remaining")} left.\n`,
      );
    }
    return EXIT_OK;
  });

export const reindexMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> =>
  runCommand(ctx, "pressbed reindex", argv, REINDEX_SPEC, REINDEX_USAGE, (parsed, json) =>
    Effect.gen(function* () {
      const heroes = flag(parsed, "heroes") || flag(parsed, "all");
      const target = parsed.pos[0];
      if (heroes && target !== undefined) {
        return yield* configFailure("Give a draft, or --heroes, not both.", EXIT_USAGE);
      }
      if (!heroes && (flag(parsed, "force") || one(parsed, "limit") !== undefined)) {
        return yield* configFailure("--force and --limit need --heroes.", EXIT_USAGE);
      }
      if (heroes) {
        const root = rstripSlash(
          yield* baseUrlFor(ctx, one(parsed, "base-url"), flag(parsed, "allow-insecure-http")),
        );
        return yield* reindexHeroes(ctx, parsed, json, root);
      }
      if (target === undefined) {
        return yield* configFailure("Give a draft ID, custom URL name or draft URL.", EXIT_USAGE);
      }
      const base = rstripSlash(
        yield* baseUrlFor(ctx, one(parsed, "base-url"), flag(parsed, "allow-insecure-http")),
      );
      const ref = yield* parseDraftRef(target, base);
      const reply = yield* makeRequest(
        ctx,
        base,
      )({ path: `/api/drafts/${ref}/reindex`, method: "POST", payload: {} }).pipe(
        Effect.catchTag("NetError", (problem) =>
          Effect.fail(failure("network", `Request failed: ${problem.message}`)),
        ),
      );
      if (json) emitJson(ctx, reply);
      else ctx.out(`Queued the ingest pipeline again for ${ref}.\n`);
      return EXIT_OK;
    }),
  );
