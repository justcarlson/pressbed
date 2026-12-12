/**
 * What a dashboard card needs beyond the draft row: who sent the file, how far the pipeline got,
 * the probe facts (size in pixels, length, the first names of a ZIP) and the card image.
 *
 * One query reads the columns of every draft on the page and one reads their derivatives, so a
 * page of 200 cards costs two reads, not 400.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import type { StorageError } from "./errors.ts";
import type { Doc } from "./util.ts";
import { asDoc, asInt, asString, parseJsonOr } from "./util.ts";

const CHUNK = 400;

/** The card image to try first, by kind. A poster beats a thumb. */
const IMAGE_ORDER = ["poster", "thumb", "site_shot", "zip_card"] as const;

interface ColumnRow {
  readonly draft_id: string;
  readonly provenance_agent: string | null;
  readonly provenance_source: string | null;
  readonly pipeline_status: string;
  readonly pipeline_done: number | bigint;
  readonly pipeline_total: number | bigint;
  readonly media_meta_json: string | null;
  readonly trashed_at: number | bigint | null;
  readonly expires_at: number | bigint | null;
}

interface ImageRow {
  readonly draft_id: string;
  readonly kind: string;
  readonly width: number | bigint | null;
  readonly height: number | bigint | null;
}

const chunks = <A>(items: ReadonlyArray<A>): Array<ReadonlyArray<A>> => {
  const out: Array<ReadonlyArray<A>> = [];
  for (let at = 0; at < items.length; at += CHUNK) out.push(items.slice(at, at + CHUNK));
  return out;
};

const slots = (count: number): string => Array.from({ length: count }, () => "?").join(",");

/** The probe facts a card shows. Anything else in the stored metadata stays out of the page. */
const cardMeta = (meta: Doc): Doc => {
  const zip = asDoc(meta["zip"]);
  const names = Array.isArray(zip?.["names"])
    ? zip["names"].filter((name): name is string => typeof name === "string").slice(0, 8)
    : [];
  return {
    ...(typeof meta["width"] === "number" ? { width: meta["width"] } : {}),
    ...(typeof meta["height"] === "number" ? { height: meta["height"] } : {}),
    ...(typeof meta["durationSeconds"] === "number"
      ? { durationSeconds: meta["durationSeconds"] }
      : {}),
    ...(zip === undefined
      ? {}
      : {
          zip: {
            entries: asInt(zip["entries"]) ?? names.length,
            total: asInt(zip["total"]) ?? names.length,
            names,
          },
        }),
  };
};

/**
 * Add the card fields to each non-page draft. A page draft comes back as it is. The order of
 * `drafts` does not change.
 */
export const withCards = (
  db: Db,
  drafts: ReadonlyArray<Doc>,
  baseUrl: string,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const assets = drafts.filter((draft) => (asString(draft["kind"]) ?? "doc") !== "doc");
    if (assets.length === 0) return [...drafts];
    const ids = assets.map((draft) => String(draft["draftId"]));
    const columns = new Map<string, ColumnRow>();
    const images = new Map<string, Array<ImageRow>>();
    for (const part of chunks(ids)) {
      const rows = yield* db.all<ColumnRow>(
        "SELECT draft_id, provenance_agent, provenance_source, pipeline_status, pipeline_done," +
          " pipeline_total, media_meta_json, trashed_at, expires_at FROM drafts" +
          ` WHERE draft_id IN (${slots(part.length)})`,
        part,
      );
      for (const row of rows) columns.set(row.draft_id, row);
      const derived = yield* db.all<ImageRow>(
        "SELECT d.draft_id, d.kind, d.width, d.height FROM draft_derivatives d" +
          " JOIN drafts r ON r.draft_id = d.draft_id" +
          " AND d.version = COALESCE(json_extract(r.doc, '$.latestVersionNumber'), 1)" +
          ` WHERE d.draft_id IN (${slots(part.length)})`,
        part,
      );
      for (const row of derived) {
        images.set(row.draft_id, [...(images.get(row.draft_id) ?? []), row]);
      }
    }
    const base = baseUrl.replace(/\/+$/u, "");
    const out: Array<Doc> = [];
    for (const draft of drafts) {
      const id = String(draft["draftId"]);
      const row = columns.get(id);
      if (row === undefined) {
        out.push(draft);
        continue;
      }
      const meta = asDoc(yield* parseJsonOr(row.media_meta_json, {}, "media metadata")) ?? {};
      const mine = images.get(id) ?? [];
      const image = IMAGE_ORDER.map((kind) => mine.find((item) => item.kind === kind)).find(
        (item) => item !== undefined,
      );
      const route = `${base}/f/${asString(draft["slug"]) || id}`;
      out.push({
        ...draft,
        provenanceAgent: row.provenance_agent,
        provenanceSource: row.provenance_source,
        pipelineStatus: row.pipeline_status,
        pipelineDone: Number(row.pipeline_done),
        pipelineTotal: Number(row.pipeline_total),
        mediaMeta: cardMeta(meta),
        cardImage:
          image === undefined
            ? null
            : {
                kind: image.kind,
                url: `${route}/derivatives/${image.kind}`,
                width: image.width === null ? null : Number(image.width),
                height: image.height === null ? null : Number(image.height),
              },
      });
    }
    return out;
  });
