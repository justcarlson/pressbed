/**
 * Admin routes for a stateful move: the READ_ONLY write fence and the logical snapshot.
 *
 *   GET  /api/admin/read-only          the fence state
 *   POST /api/admin/read-only          `{"readOnly": true|false}`: flip the fence
 *   GET  /api/admin/snapshot/export    every table and every page object, as one JSON document
 *   POST /api/admin/snapshot/import    load a snapshot into an empty store; the reply is the parity receipt
 *
 * The caller needs the bootstrap token or an admin key. The import is the only write that a fenced
 * server takes, and only into a store with no data: a move can fence its target and still load it.
 * Export and import write no audit row, so the exported counts stay exact on the source and the
 * parity counts stay exact on the target. They go to the audit log sink only.
 */
import { Duration, Effect, Option, Predicate, Schema } from "effect";
import { blobKey } from "../../store/blob-store.ts";
import { InvalidInput, PermissionDenied } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import type { ReindexOptions } from "../../store/hero-index.ts";
import { exportSnapshot, importSnapshot, SnapshotJson } from "../../store/snapshot.ts";
import type { Doc } from "../../store/util.ts";
import { readControlBody } from "../body.ts";
import { bytes } from "../context.ts";
import type { Ctx, Early, Reply, Who } from "../context.ts";
import { runContentSweep } from "../content-sweep.ts";
import { failJson, json, jsonError } from "../reply.ts";
import { auditEvent, maintenanceAccess } from "../session.ts";
import { adminJob, adminSweep, hasLivePublicShares } from "./public-shares.ts";

/** How long a freeze waits for admitted writes. The fence stays on after a timeout, so a retry waits again. */
const DRAIN_TIMEOUT_MS = 30_000;

export const READ_ONLY_ROUTE = "/api/admin/read-only";
export const SNAPSHOT_EXPORT_ROUTE = "/api/admin/snapshot/export";
export const SNAPSHOT_IMPORT_ROUTE = "/api/admin/snapshot/import";
export const PUBLIC_SHARE_SWEEP_ROUTE = "/api/admin/public-shares/sweep";
export const CONTENT_SWEEP_ROUTE = "/api/admin/sweep";
const REINDEX_HEROES_ROUTE = "/api/admin/reindex-heroes";
export const SNAPSHOT_BLOB_RE = /^\/api\/admin\/snapshot\/blobs\/([0-9a-f]{64})$/;
const PUBLIC_SHARE_JOB_RE = /^\/api\/admin\/public-shares\/jobs\/([A-Za-z0-9_-]{16,32})$/;

/** The largest snapshot a request may carry: 512 MiB of JSON. */
export const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;

/** True for a path that this module serves. */
export const isAdminRoute = (path: string): boolean => path.startsWith("/api/admin/");

const isAdmin = (who: Who): boolean =>
  who["apiKeyId"] === "bootstrap" || who["instanceRole"] === "admin";

const logOnly = (ctx: Ctx, event: string, who: Who, detail: Doc): Effect.Effect<void> =>
  ctx.shared.audit
    .emit({
      event,
      actor: who as never,
      targetType: "instance",
      targetId: "snapshot",
      outcome: "success",
      detail: { sourceIp: ctx.sourceIp, ...detail },
    })
    .pipe(Effect.catch(() => Effect.void));

/** Read the snapshot body: one valid Content-Length, up to `MAX_SNAPSHOT_BYTES`. */
const readSnapshotBody = (ctx: Ctx): Effect.Effect<Uint8Array, Early> =>
  Effect.gen(function* () {
    if (ctx.header("Transfer-Encoding")) {
      return yield* failJson(400, "Transfer-Encoding is not supported.");
    }
    const lengths = ctx.headerAll("Content-Length");
    const header = lengths[0];
    if (lengths.length !== 1 || header === undefined || !/^[0-9]{1,12}$/.test(header)) {
      return yield* failJson(411, "One valid Content-Length is required.");
    }
    const length = Number.parseInt(header, 10);
    if (length === 0) {
      return yield* failJson(400, "Snapshot body is empty.");
    }
    if (length > MAX_SNAPSHOT_BYTES) {
      return yield* failJson(413, "Snapshot body too large.");
    }
    return yield* Effect.catchTag(ctx.readBody(length), "BodyReadError", () =>
      failJson(400, "Snapshot body was incomplete."),
    );
  });

const jsonBody = (status: number, body: string): Reply => {
  const raw = bytes(body);
  return {
    status,
    headers: [
      ["Content-Type", "application/json; charset=utf-8"],
      ["Cache-Control", "no-store"],
      ["X-Content-Type-Options", "nosniff"],
      ["Content-Length", String(raw.length)],
    ],
    body: raw,
  };
};

/** A positive whole number from an optional JSON field. */
const countField = (
  payload: Doc,
  name: string,
): Effect.Effect<number | undefined, InvalidInput> => {
  const value = payload[name];
  if (value === undefined || value === null) {
    return Effect.succeed(undefined);
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? Effect.succeed(value)
    : Effect.fail(new InvalidInput({ message: `${name} must be a positive whole number.` }));
};

/** The body of `POST /api/admin/reindex-heroes`: every field is optional. */
const reindexOptions = (payload: Doc): Effect.Effect<ReindexOptions, InvalidInput> =>
  Effect.gen(function* () {
    const force = payload["force"];
    if (force !== undefined && force !== null && !Predicate.isBoolean(force)) {
      return yield* new InvalidInput({ message: "force must be true or false." });
    }
    return {
      force: force === true,
      limit: yield* countField(payload, "limit"),
      batchSize: yield* countField(payload, "batchSize"),
    };
  });

/** Serve one `/api/admin/...` request for the caller `who`. */
export const adminApi = (
  ctx: Ctx,
  method: string,
  path: string,
  who: Who,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    if (!isAdmin(who) || !maintenanceAccess(ctx, who)) {
      return yield* new PermissionDenied({ message: "Admin role required." });
    }
    const { store, writeFence } = ctx.shared;

    if (path === READ_ONLY_ROUTE) {
      if (method === "GET") {
        return json(200, { ok: true, readOnly: yield* writeFence.isReadOnly });
      }
      if (method === "POST") {
        const payload = yield* readControlBody(ctx);
        const wanted = payload["readOnly"];
        if (!Predicate.isBoolean(wanted)) {
          return yield* new InvalidInput({ message: "readOnly must be true or false." });
        }
        // Log the freeze before it starts and the thaw after it ends: the row needs a writable store.
        if (wanted) {
          yield* auditEvent(ctx, "admin.read_only", who, "instance", "write-fence", {
            detail: { readOnly: true },
          });
          // Answer only after every write already admitted has finished: an acknowledged freeze
          // means the export that follows holds every write the server ever accepted.
          const drained = yield* Effect.timeoutOption(
            writeFence.set(true),
            Duration.millis(DRAIN_TIMEOUT_MS),
          );
          if (Option.isNone(drained)) {
            return json(504, {
              ok: false,
              code: "drain_timeout",
              error: "Writes already running did not finish. Retry to wait again.",
            });
          }
        } else {
          yield* writeFence.set(false);
          yield* auditEvent(ctx, "admin.read_only", who, "instance", "write-fence", {
            detail: { readOnly: false },
          });
        }
        return json(200, { ok: true, readOnly: wanted });
      }
    }

    if (path === CONTENT_SWEEP_ROUTE && method === "POST") {
      const done = yield* runContentSweep(ctx.shared);
      yield* auditEvent(ctx, "admin.content_sweep", who, "instance", "content", {
        detail: { ...done },
      });
      return json(200, { ok: true, ...done });
    }
    if (path === REINDEX_HEROES_ROUTE && method === "POST") {
      const payload = yield* readControlBody(ctx);
      const options = yield* reindexOptions(payload);
      const done = yield* store.reindexHeroes(options);
      yield* auditEvent(ctx, "admin.reindex_heroes", who, "instance", "heroes", {
        detail: { ...done },
      });
      return json(200, { ok: true, ...done });
    }
    if (path === PUBLIC_SHARE_SWEEP_ROUTE && method === "POST") {
      return yield* adminSweep(ctx);
    }
    const publicJob = PUBLIC_SHARE_JOB_RE.exec(path);
    if (publicJob !== null && method === "GET") {
      return yield* adminJob(ctx, publicJob[1] ?? "");
    }

    if (path === SNAPSHOT_EXPORT_ROUTE && method === "GET") {
      // The snapshot holds no share ledger: refuse while an internet link is live, so a restore
      // cannot leave a link online that the new server does not know about.
      if (yield* hasLivePublicShares(ctx)) {
        return json(409, {
          ok: false,
          code: "active_public_shares",
          error: "Revoke every internet link before you export a snapshot.",
        });
      }
      const frozen = yield* writeFence.isReadOnly;
      const snapshot = yield* exportSnapshot(store, { frozen });
      const encoded = yield* Effect.mapError(
        Schema.encodeEffect(SnapshotJson)(snapshot),
        () => new InvalidInput({ message: "The snapshot could not be encoded." }),
      );
      yield* logOnly(ctx, "admin.snapshot.export", who, {
        frozen,
        blobs: snapshot.blobs.length,
        tables: snapshot.manifest.tables,
      });
      return jsonBody(200, encoded);
    }

    const snapshotBlob = SNAPSHOT_BLOB_RE.exec(path);
    if (snapshotBlob !== null && (method === "GET" || method === "HEAD")) {
      const sha256 = snapshotBlob[1] ?? "";
      const size = (yield* store.blobs.head(blobKey(sha256)))?.size;
      const stream = size === undefined ? undefined : yield* store.blobs.getStream(blobKey(sha256));
      if (size === undefined || stream === undefined) {
        return jsonError(404, "Blob not found.");
      }
      return {
        status: 200,
        headers: [
          ["Content-Type", "application/octet-stream"],
          ["Cache-Control", "no-store"],
          ["X-Content-Type-Options", "nosniff"],
          ["Content-Length", String(size)],
        ],
        stream,
      };
    }
    if (snapshotBlob !== null && method === "PUT") {
      // The object only: the import adds the row, and a row here would make the store non-empty.
      const body = ctx.bodyStream;
      if (body === undefined) {
        return yield* failJson(501, "This host cannot stream uploads.");
      }
      const stored = yield* store.blobs.putContent(body, {
        maxBytes: ctx.shared.config.maxBlobBytes,
        expectedSha256: snapshotBlob[1],
      });
      return json(200, { ok: true, sha256: stored.sha256, sizeBytes: stored.size });
    }

    if (path === SNAPSHOT_IMPORT_ROUTE && method === "POST") {
      const raw = yield* readSnapshotBody(ctx);
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(raw),
        catch: () => new InvalidInput({ message: "Body is not valid UTF-8." }),
      });
      const snapshot = yield* Effect.mapError(
        Schema.decodeUnknownEffect(SnapshotJson)(text),
        () => new InvalidInput({ message: "Body is not a Pressbed snapshot." }),
      );
      const receipt = yield* importSnapshot(store, snapshot);
      yield* logOnly(ctx, "admin.snapshot.import", who, {
        ok: receipt.ok,
        blobs: receipt.blobs.matched,
      });
      return json(receipt.ok ? 200 : 409, { ...receipt });
    }

    return jsonError(404, "Not found.");
  });
