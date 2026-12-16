/**
 * What a dashboard card needs beyond the draft row: who sent the file, how far the pipeline got,
 * the probe facts (size in pixels, length, the first names of a ZIP) and the card image.
 *
 * One query reads the columns of every draft on the page and one reads their derivatives, so a
 * page of 200 cards costs two reads, not 400. Every kind gets a card: a page draft shows its hero
 * image when the hero index found one.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import type { StorageError } from "./errors.ts";
import type { Doc } from "./util.ts";
import { asDoc, asInt, asString, parseJsonOr } from "./util.ts";

const CHUNK = 400;

/** The card image to try first, by kind. A poster beats a thumb. */
const IMAGE_ORDER = ["poster", "thumb", "site_shot", "hero", "zip_card"] as const;

/** A raw image up to this size may stand in as its own card image. */
const RAW_IMAGE_LIMIT = 10 * 1024 * 1024;

interface ColumnRow {
  readonly draft_id: string;
  readonly kind: string | null;
  readonly mime_type: string | null;
  readonly size_bytes: number | bigint | null;
  readonly provenance_agent: string | null;
  readonly provenance_source: string | null;
  readonly pipeline_status: string;
  readonly pipeline_done: number | bigint;
  readonly pipeline_total: number | bigint;
  readonly media_meta_json: string | null;
  readonly trashed_at: number | bigint | null;
  readonly expires_at: number | bigint | null;
  readonly hero_url: string | null;
  readonly hero_kind: string | null;
  readonly hero_width: number | bigint | null;
  readonly hero_height: number | bigint | null;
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

const numberOrNull = (value: number | bigint | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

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

interface CardImage {
  readonly kind: string;
  readonly url: string;
  readonly width: number | null;
  readonly height: number | null;
}

/** A derivative first, then the indexed hero URL, then a small raw image of a media draft. */
const pickImage = (
  row: ColumnRow,
  mine: ReadonlyArray<ImageRow>,
  route: string,
  meta: Doc,
): CardImage | null => {
  const derived = IMAGE_ORDER.map((kind) => mine.find((item) => item.kind === kind)).find(
    (item) => item !== undefined,
  );
  if (derived !== undefined) {
    return {
      kind: derived.kind,
      url: `${route}/derivatives/${derived.kind}`,
      width: numberOrNull(derived.width),
      height: numberOrNull(derived.height),
    };
  }
  if (row.hero_url !== null && row.hero_url !== "") {
    return {
      kind: row.hero_kind === null || row.hero_kind === "" ? "hero" : row.hero_kind,
      url: row.hero_url,
      width: numberOrNull(row.hero_width),
      height: numberOrNull(row.hero_height),
    };
  }
  if (
    row.kind === "media" &&
    (row.mime_type ?? "").toLowerCase().startsWith("image/") &&
    Number(row.size_bytes ?? 0) <= RAW_IMAGE_LIMIT
  ) {
    return {
      kind: "raw_image",
      url: `${route}/raw`,
      width: typeof meta["width"] === "number" ? meta["width"] : null,
      height: typeof meta["height"] === "number" ? meta["height"] : null,
    };
  }
  return null;
};

/** Add the card fields to each draft of a page, of any kind. The order of `drafts` does not change. */
export const withCards = (
  db: Db,
  drafts: ReadonlyArray<Doc>,
  baseUrl: string,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    if (drafts.length === 0) return [];
    const ids = drafts.map((draft) => String(draft["draftId"]));
    const columns = new Map<string, ColumnRow>();
    const images = new Map<string, Array<ImageRow>>();
    for (const part of chunks(ids)) {
      const rows = yield* db.all<ColumnRow>(
        "SELECT draft_id, kind, mime_type, size_bytes, provenance_agent, provenance_source," +
          " pipeline_status, pipeline_done, pipeline_total, media_meta_json, trashed_at," +
          " expires_at, hero_url, hero_kind, hero_width, hero_height FROM drafts" +
          ` WHERE draft_id IN (${slots(part.length)})`,
        part,
      );
      for (const row of rows) columns.set(row.draft_id, row);
      const derived = yield* db.all<ImageRow>(
        "SELECT d.draft_id, d.kind, d.width, d.height FROM draft_derivatives d" +
          " JOIN drafts r ON r.draft_id = d.draft_id" +
          " AND d.version = COALESCE(r.latest_version, 1)" +
          ` WHERE d.draft_id IN (${slots(part.length)})`,
        part,
      );
      for (const row of derived) {
        const list = images.get(row.draft_id);
        if (list === undefined) images.set(row.draft_id, [row]);
        else list.push(row);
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
      const kind = asString(draft["kind"]) ?? "doc";
      const route = `${base}/${kind === "doc" ? "d" : "f"}/${asString(draft["slug"]) || id}`;
      if (kind === "doc") {
        // A document keeps its recorded shape. Only a hero image adds a field.
        const image = pickImage(row, images.get(id) ?? [], route, meta);
        out.push(image === null ? draft : { ...draft, cardImage: image });
        continue;
      }
      out.push({
        ...draft,
        provenanceAgent: row.provenance_agent,
        provenanceSource: row.provenance_source,
        pipelineStatus: row.pipeline_status,
        pipelineDone: Number(row.pipeline_done),
        pipelineTotal: Number(row.pipeline_total),
        mediaMeta: cardMeta(meta),
        cardImage: pickImage(row, images.get(id) ?? [], route, meta),
      });
    }
    return out;
  });
