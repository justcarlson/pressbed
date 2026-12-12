/**
 * The ingest queue rows that a commit writes: the step list of a draft, its jobs, the pipeline
 * counters and the filename search rows.
 *
 * `assets.ts` and `sites.ts` call these inside their commit transaction, so a draft never exists
 * without its jobs. The claim, complete and reindex paths are in `ingest.ts`.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import type { StorageError } from "./errors.ts";
import type { Doc } from "./util.ts";
import { asDoc, asString, newId, parseJsonOr, textOrNull } from "./util.ts";

export const INGEST_STEPS = [
  "probe",
  "thumb",
  "site_shot",
  "transcript",
  "summary",
  "index",
] as const;
export type IngestStep = (typeof INGEST_STEPS)[number];

/** A job is retried until this many tries have used up the lease. */
export const MAX_ATTEMPTS = 3;
/** Seconds a worker may keep a job without a heartbeat. */
export const LEASE_TTL_SECONDS = 300;
/** The most characters of file names that one draft puts in the search index. */
export const MAX_NAMES_CHARS = 16 * 1024;

const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  "txt md json csv xml yaml yml html js ts py sh log".split(" "),
);

export interface StepSubject {
  readonly kind: string;
  readonly mimeType: string | null;
  readonly filename: string | null;
}

const extensionOf = (filename: string | null): string => {
  const name = filename ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/** The steps of one draft, in the order they run. */
export const stepsFor = (subject: StepSubject): ReadonlyArray<IngestStep> => {
  const mime = (subject.mimeType ?? "").toLowerCase();
  const extension = extensionOf(subject.filename);
  if (subject.kind === "site") {
    return ["site_shot", "summary", "index"];
  }
  if (mime.startsWith("video/")) {
    return ["probe", "thumb", "transcript", "summary", "index"];
  }
  if (mime.startsWith("audio/")) {
    return ["probe", "transcript", "summary", "index"];
  }
  if (mime.startsWith("image/")) {
    return ["probe", "thumb", "index"];
  }
  if (extension === "zip" || mime === "application/zip") {
    return ["probe", "thumb", "index"];
  }
  if (mime.startsWith("text/") || TEXT_EXTENSIONS.has(extension)) {
    return ["probe", "summary", "index"];
  }
  return ["probe", "index"];
};

/** Join names into one string of at most `MAX_NAMES_CHARS` characters. */
export const namesText = (names: ReadonlyArray<string>): string => {
  let text = "";
  for (const name of names) {
    const clean = [...name]
      .map((char) => ((char.codePointAt(0) ?? 0) < 0x20 ? " " : char))
      .join("")
      .trim();
    if (clean === "") {
      continue;
    }
    const next = text === "" ? clean : `${text}\n${clean}`;
    if (next.length > MAX_NAMES_CHARS) {
      return next.slice(0, MAX_NAMES_CHARS);
    }
    text = next;
  }
  return text;
};

/** Write the counters of a draft from its jobs of one version. */
export const recomputePipeline = (
  db: Db,
  draftId: string,
  version: number,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ readonly status: string; readonly n: number | bigint }>(
      "SELECT status, COUNT(*) AS n FROM ingest_jobs WHERE draft_id = ? AND version = ?" +
        " GROUP BY status",
      [draftId, version],
    );
    const count = (status: string): number =>
      Number(rows.find((row) => row.status === status)?.n ?? 0);
    const total = rows.reduce((sum, row) => sum + Number(row.n), 0);
    const finished = count("done") + count("skipped");
    const open = count("pending") + count("running");
    let status = "none";
    if (total > 0) {
      if (open === 0) {
        status = count("failed") > 0 ? "failed" : "done";
      } else {
        status = count("running") > 0 || finished + count("failed") > 0 ? "running" : "queued";
      }
    }
    yield* db.run(
      "UPDATE drafts SET pipeline_status = ?, pipeline_done = ?, pipeline_total = ?" +
        " WHERE draft_id = ?",
      [status, finished, total, draftId],
    );
  });

/** Insert one pending job per step and put the draft in the `queued` state. */
export const enqueueJobs = (
  db: Db,
  draftId: string,
  version: number,
  steps: ReadonlyArray<IngestStep>,
  nowSeconds: number,
): Effect.Effect<ReadonlyArray<string>, StorageError> =>
  Effect.gen(function* () {
    const ids: Array<string> = [];
    for (const step of steps) {
      const id = newId() + newId();
      ids.push(id);
      yield* db.run(
        "INSERT INTO ingest_jobs (id, draft_id, version, step, status, attempts, created_at," +
          " updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)",
        [id, draftId, version, step, nowSeconds, nowSeconds],
      );
    }
    yield* db.run(
      "UPDATE drafts SET pipeline_status = ?, pipeline_done = 0, pipeline_total = ?" +
        " WHERE draft_id = ?",
      [steps.length === 0 ? "none" : "queued", steps.length, draftId],
    );
    return ids;
  });

/** Replace the one search row of a draft in both asset indexes. */
export const writeAssetIndex = (
  db: Db,
  draftId: string,
  row: {
    readonly autoSummary: string | null;
    readonly transcript: string | null;
    readonly agent: string | null;
    readonly names: string;
  },
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    yield* db.run("DELETE FROM asset_search WHERE draft_id = ?", [draftId]);
    yield* db.run("DELETE FROM asset_name_trigram WHERE draft_id = ?", [draftId]);
    yield* db.run(
      "INSERT INTO asset_search (draft_id, auto_summary, transcript, provenance_agent, filenames)" +
        " VALUES (?, ?, ?, ?, ?)",
      [draftId, row.autoSummary ?? "", row.transcript ?? "", row.agent ?? "", row.names],
    );
    yield* db.run("INSERT INTO asset_name_trigram (draft_id, filenames) VALUES (?, ?)", [
      draftId,
      row.names,
    ]);
  });

/**
 * Index the file names and the sending agent of a fresh draft, so a name search works before any
 * worker has run.
 */
export const indexNames = (
  db: Db,
  draftId: string,
  names: ReadonlyArray<string>,
  agent: string | undefined,
): Effect.Effect<void, StorageError> =>
  writeAssetIndex(db, draftId, {
    autoSummary: null,
    transcript: null,
    agent: textOrNull(agent),
    names: namesText(names),
  });

interface AssetRow {
  readonly pipeline_status: string;
  readonly pipeline_done: number | bigint;
  readonly pipeline_total: number | bigint;
  readonly auto_summary: string | null;
  readonly transcript: string | null;
  readonly media_meta_json: string | null;
}

interface DerivativeRow {
  readonly kind: string;
  readonly mime_type: string | null;
  readonly size_bytes: number | bigint;
  readonly width: number | bigint | null;
  readonly height: number | bigint | null;
}

/**
 * The asset fields of a file, media or site draft: the pipeline counters, the text that workers
 * found and the derivatives of the latest version. A page draft has none.
 */
export const assetView = (db: Db, draft: Doc, baseUrl: string): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const draftId = String(draft["draftId"]);
    const kind = asString(draft["kind"]) ?? "doc";
    if (kind === "doc") {
      return {};
    }
    const row = yield* db.get<AssetRow>(
      "SELECT pipeline_status, pipeline_done, pipeline_total, auto_summary, transcript," +
        " media_meta_json FROM drafts WHERE draft_id = ?",
      [draftId],
    );
    if (row === undefined) {
      return {};
    }
    const version = Number(draft["latestVersionNumber"] ?? 1);
    const derivatives = yield* db.all<DerivativeRow>(
      "SELECT kind, mime_type, size_bytes, width, height FROM draft_derivatives" +
        " WHERE draft_id = ? AND version = ? ORDER BY kind",
      [draftId, version],
    );
    const meta = asDoc(yield* parseJsonOr(row.media_meta_json, {}, "media metadata")) ?? {};
    const route = `${baseUrl.replace(/\/+$/u, "")}/f/${asString(draft["slug"]) || draftId}`;
    return {
      pipelineStatus: row.pipeline_status,
      pipelineDone: Number(row.pipeline_done),
      pipelineTotal: Number(row.pipeline_total),
      autoSummary: row.auto_summary,
      transcript: row.transcript,
      mediaMeta: meta,
      derivatives: Object.fromEntries(
        derivatives.map((item) => [
          item.kind,
          {
            url: `${route}/derivatives/${item.kind}`,
            mimeType: item.mime_type,
            sizeBytes: Number(item.size_bytes),
            width: item.width === null ? null : Number(item.width),
            height: item.height === null ? null : Number(item.height),
          },
        ]),
      ),
    };
  });
