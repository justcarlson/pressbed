/**
 * Create or update a draft (`Store.upsert` in `tailplan_server.py`).
 *
 * One transaction holds the whole call. `BEGIN IMMEDIATE` takes the write lock first, so two
 * processes that upload with the same request key or slug cannot both pass the checks. Page files
 * are written before the rows, as in Python; a failed transaction leaves only unused, immutable
 * version files.
 */
import { Clock, Duration, Effect } from "effect";
import { uploadContentHash, validateHtmlDetailed } from "@pressbed/core/html-validator";
import { MAX_VERSION_NUMBER, slugProblem } from "@pressbed/core/schemas";
import {
  ConflictError,
  IdempotencyConflict,
  InvalidInput,
  NotFoundError,
  PermissionDenied,
  StorageError,
} from "./errors.ts";
import { MAX_IDEMPOTENCY_RECEIPTS } from "./limits.ts";
import { extractPagesText } from "./search-text.ts";
import type { Doc } from "./util.ts";
import {
  asDoc,
  asInt,
  asString,
  cleanText,
  compareText,
  docJson,
  fingerprintText,
  newId,
  nowIso,
  orElse,
  parseDoc,
  sha256Text,
  sortedUnique,
  titleFromHtml,
  truthy,
} from "./util.ts";
import type { DraftsCtx } from "./drafts.ts";
import {
  accountOf,
  decodeDraft,
  draftIdOf,
  draftIdTaken,
  findBySlug,
  indexDraft,
  insertVersionRow,
  malformed,
  normalizeTagList,
  ownedDraft,
  saveDraftRow,
  syncTagRows,
  versionRecords,
  versionRows,
} from "./drafts.ts";

export interface PageInput {
  readonly path: string;
  readonly html: string;
}

/** What the validator found in one page. The HTTP layer may pass it in to skip a second pass. */
export interface PageCheck {
  readonly path: string;
  readonly title: string | null;
  readonly hasScripts: boolean;
  readonly bytes: number;
  readonly externalImageHosts: ReadonlyArray<string>;
}

export interface GrantInput {
  readonly type: string;
  readonly value: string;
  readonly role: string;
}

export interface UpsertInput {
  /** The index page, when `files` is not set. */
  readonly html?: string | null | undefined;
  /** Every page of a multi-page upload; one of them is `index.html`. */
  readonly files?: ReadonlyArray<PageInput> | null | undefined;
  readonly filename?: string | null | undefined;
  readonly draftId?: string | null | undefined;
  readonly baseUrl: string;
  readonly requestKey?: string | null | undefined;
  readonly accountId?: string | undefined;
  readonly description?: string | null | undefined;
  readonly metadata?: Doc | undefined;
  readonly audit?: Doc | undefined;
  readonly slug?: string | null | undefined;
  readonly validation?: ReadonlyArray<PageCheck> | undefined;
  readonly workspace?: string | null | undefined;
  readonly defaultWorkspace?: string | null | undefined;
  readonly visibility?: string | null | undefined;
  readonly grants?: ReadonlyArray<GrantInput> | null | undefined;
  readonly tags?: unknown;
  readonly favorite?: unknown;
}

export type UpsertError =
  | StorageError
  | NotFoundError
  | InvalidInput
  | PermissionDenied
  | ConflictError
  | IdempotencyConflict;

const REPO_FIELDS = ["repoHost", "repoOrg", "repoName"] as const;
const DRAFT_NOT_FOUND = "Draft not found.";

const trimSlash = (base: string): string => base.replace(/\/+$/u, "");

const repoFields = (metadata: Doc, draft: Doc): Doc =>
  Object.fromEntries(
    REPO_FIELDS.map((field) => [field, orElse(metadata[field], draft[field])] as const),
  );

const checkOf = (page: PageInput, given: ReadonlyArray<PageCheck> | undefined): PageCheck => {
  const found = given?.find((check) => check.path === page.path);
  if (found !== undefined) {
    return found;
  }
  const checked = validateHtmlDetailed(page.html, { maxBytes: undefined });
  return {
    path: page.path,
    title: checked.title,
    hasScripts: checked.hasScripts,
    bytes: checked.bytes,
    externalImageHosts: checked.externalImageHosts,
  };
};

const legacyFingerprints = (
  input: {
    readonly indexHtml: string;
    readonly filename: string | null;
    readonly draftId: string | null;
    readonly accountId: string;
    readonly description: string | null;
    readonly metadata: Doc;
  },
  eligibleForFirst: boolean,
): Array<string> => {
  const found: Array<string> = [];
  if (eligibleForFirst) {
    found.push(
      sha256Text(
        fingerprintText({
          html: input.indexHtml,
          filename: input.filename,
          draftId: input.draftId,
        }),
      ),
    );
  }
  found.push(
    sha256Text(
      fingerprintText({
        html: input.indexHtml,
        filename: input.filename,
        draftId: input.draftId,
        accountId: input.accountId,
        description: input.description,
        metadata: input.metadata,
      }),
    ),
  );
  return found;
};

/** Everything `upsertDraft` derives from the input before it opens a transaction. */
interface Prepared {
  readonly accountId: string;
  readonly filename: string | null;
  readonly draftId: string | null;
  readonly description: string | null;
  readonly metadata: Doc;
  readonly audit: Doc;
  readonly slug: string | null;
  readonly workspace: string | null;
  readonly visibility: string | null;
  readonly grants: ReadonlyArray<GrantInput>;
  readonly baseUrl: string;
  readonly favorite: boolean | null;
  readonly tags: ReadonlyArray<string> | null;
  readonly pages: ReadonlyArray<PageInput>;
  readonly indexHtml: string;
  readonly extraPages: ReadonlyArray<PageInput>;
  readonly multiPage: boolean;
  readonly contentHash: string;
  readonly totalBytes: number;
}

export const upsertDraft = (ctx: DraftsCtx, input: UpsertInput): Effect.Effect<Doc, UpsertError> =>
  Effect.gen(function* () {
    const accountId = input.accountId ?? "local";
    const filename = input.filename ?? null;
    const draftId = input.draftId ?? null;
    const description = input.description ?? null;
    const metadata = input.metadata ?? {};
    const audit = input.audit ?? {};
    const slug = input.slug ?? null;
    const workspace = input.workspace ?? null;
    const visibility = input.visibility ?? null;
    const grants = input.grants ?? [];
    const baseUrl = trimSlash(input.baseUrl);

    if (
      input.favorite !== null &&
      input.favorite !== undefined &&
      typeof input.favorite !== "boolean"
    ) {
      return yield* new InvalidInput({ message: "favorite must be true or false." });
    }
    const favorite = typeof input.favorite === "boolean" ? input.favorite : null;
    const tags =
      input.tags === null || input.tags === undefined ? null : yield* normalizeTagList(input.tags);

    const pages: ReadonlyArray<PageInput> =
      input.files !== null && input.files !== undefined
        ? input.files.map((page) => ({ path: page.path, html: page.html }))
        : [{ path: "index.html", html: input.html ?? "" }];
    const indexPage = pages.find((page) => page.path === "index.html");
    if (indexPage === undefined) {
      return yield* new InvalidInput({ message: "An upload needs an index.html page." });
    }
    const indexHtml = indexPage.html;
    const extraPages = pages.filter((page) => page.path !== "index.html");
    const multiPage = pages.length > 1;
    const contentHash = uploadContentHash(pages);
    const totalBytes = pages.reduce((sum, page) => sum + Buffer.byteLength(page.html, "utf8"), 0);

    if (slug !== null) {
      if (accountId === "anonymous") {
        return yield* new PermissionDenied({
          message: "Custom URLs require an authenticated account.",
        });
      }
      const problem = slugProblem(slug);
      if (problem !== undefined) {
        return yield* new InvalidInput({ message: problem });
      }
    }

    const plan = planUpsert(ctx, input, {
      accountId,
      filename,
      draftId,
      description,
      metadata,
      audit,
      slug,
      workspace,
      visibility,
      grants,
      baseUrl,
      favorite,
      tags,
      pages,
      indexHtml,
      extraPages,
      multiPage,
      contentHash,
      totalBytes,
    });

    // One writer at a time: plan, store the objects, then commit the rows. A failed or stale commit
    // retries from the plan, because the plan reads the rows the commit would replace.
    return yield* ctx.writeLock.withPermit(
      Effect.gen(function* () {
        for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
          const planned = yield* plan;
          if (planned.kind === "done") {
            return planned.doc;
          }
          // Content is stored outside any SQL transaction: a Durable Object transaction must not
          // stay open across blob I/O (R2 is async), and unused objects are harmless.
          let stored = true;
          for (const write of planned.writes) {
            stored = stored && (yield* storeObject(ctx, write));
          }
          if (!stored) {
            // Another writer owns the object this plan targets. Wait a beat, then replan: if it
            // committed, the next plan numbers the version after it.
            yield* Effect.sleep(Duration.millis(25 * (attempt + 1)));
            continue;
          }
          const committed = yield* ctx.db.tx(
            Effect.gen(function* () {
              return (yield* stillCurrent(ctx, planned.expect)) ? yield* planned.commit : undefined;
            }),
          );
          if (committed !== undefined) {
            return committed;
          }
        }
        return yield* new StorageError({ message: "Draft changed while it was being saved." });
      }),
    );
  });

const MAX_COMMIT_ATTEMPTS = 5;

/** An object nobody committed for this long is the leftover of a failed write, so it may be replaced. */
const ORPHAN_GRACE_MS = 60_000;

/**
 * Store one planned object without replacing another writer's. Two `Store`s on one data folder
 * hold separate locks and can plan the same next version, so a plain overwrite could corrupt the
 * version the other one committed. `false` when a different, recent object is in the way.
 */
const storeObject = (
  ctx: DraftsCtx,
  write: { readonly ref: string; readonly text: string },
): Effect.Effect<boolean, StorageError> =>
  Effect.gen(function* () {
    if (yield* ctx.blobs.create(write.ref, write.text)) {
      return true;
    }
    const modified = yield* ctx.blobs.modifiedAt(write.ref);
    const now = yield* Clock.currentTimeMillis;
    if (modified === undefined || now - modified <= ORPHAN_GRACE_MS) {
      return false;
    }
    yield* ctx.blobs.put(write.ref, write.text);
    return true;
  });

/** What the plan read, so the commit can tell whether any of it changed. */
interface Expectation {
  readonly draftId: string;
  /** The draft row's `doc` at plan time, or `null` for a draft that does not exist yet. */
  readonly doc: string | null;
  readonly requestKey: string | null;
  readonly slug: string | null;
  readonly slugOwner: string | null;
}

const stillCurrent = (ctx: DraftsCtx, expect: Expectation): Effect.Effect<boolean, StorageError> =>
  Effect.gen(function* () {
    const row = yield* ctx.db.get<{ readonly doc: string }>(
      "SELECT doc FROM drafts WHERE draft_id = ?",
      [expect.draftId],
    );
    if ((row?.doc ?? null) !== expect.doc) {
      return false;
    }
    if (expect.requestKey !== null) {
      const receipt = yield* ctx.db.get<{ readonly doc: string }>(
        "SELECT doc FROM idempotency_keys WHERE request_key = ?",
        [expect.requestKey],
      );
      if (receipt !== undefined) {
        return false;
      }
    }
    if (expect.slug !== null) {
      const owner = yield* findBySlug(ctx.db, expect.slug);
      if ((owner === undefined ? null : draftIdOf(owner)) !== expect.slugOwner) {
        return false;
      }
    }
    return true;
  });

type Planned =
  | { readonly kind: "done"; readonly doc: Doc }
  | {
      readonly kind: "stored";
      readonly writes: ReadonlyArray<{ readonly ref: string; readonly text: string }>;
      readonly expect: Expectation;
      readonly commit: Effect.Effect<Doc, UpsertError>;
    };

const planUpsert = (
  ctx: DraftsCtx,
  input: UpsertInput,
  prepared: Prepared,
): Effect.Effect<Planned, UpsertError> =>
  ctx.db.tx(
    Effect.gen(function* () {
      const {
        accountId,
        filename,
        draftId,
        description,
        metadata,
        audit,
        slug,
        workspace,
        visibility,
        grants,
        baseUrl,
        favorite,
        tags,
        pages,
        indexHtml,
        extraPages,
        multiPage,
        contentHash,
        totalBytes,
      } = prepared;
      if (slug !== null && (yield* draftIdTaken(ctx.db, slug))) {
        return yield* new ConflictError({
          message: `The custom URL "${slug}" conflicts with an existing draft ID.`,
        });
      }
      const slugDraft = truthy(slug) && slug !== null ? yield* findBySlug(ctx.db, slug) : undefined;
      if (slugDraft !== undefined) {
        if (accountOf(slugDraft) !== accountId) {
          return yield* new ConflictError({
            message: `The custom URL "${slug}" belongs to another account.`,
          });
        }
        if (truthy(draftId) && draftIdOf(slugDraft) !== draftId) {
          return yield* new ConflictError({
            message:
              `The custom URL "${slug}" already names draft ${draftIdOf(slugDraft)}. ` +
              "Upload with --slug alone to update it.",
            code: "slug_names_other_draft",
          });
        }
      }
      const resolvedId = slugDraft !== undefined ? draftIdOf(slugDraft) : draftId;
      if (truthy(resolvedId) && resolvedId !== null) {
        yield* ownedDraft(ctx.db, resolvedId, accountId);
      }
      const requestKey =
        truthy(input.requestKey) && input.requestKey !== null && input.requestKey !== undefined
          ? accountId === "local"
            ? input.requestKey
            : sha256Text(`${accountId}:${input.requestKey}`)
          : null;

      const fingerprintPayload: Doc = {
        html: extraPages.length === 0 ? indexHtml : null,
        contentHash: extraPages.length > 0 ? contentHash : null,
        filename,
        draftId,
        slug,
        accountId,
        description,
        metadata,
        ...(grants.length > 0 ? { grants } : {}),
        ...(workspace !== null ? { workspace } : {}),
        ...(visibility !== null ? { visibility } : {}),
        ...(tags !== null ? { tags } : {}),
        ...(favorite !== null ? { favorite } : {}),
      };
      const fingerprint = sha256Text(fingerprintText(fingerprintPayload));

      // --- Replay ---
      if (requestKey !== null) {
        const stored = yield* ctx.db.get<{ readonly doc: string }>(
          "SELECT doc FROM idempotency_keys WHERE request_key = ?",
          [requestKey],
        );
        if (stored !== undefined) {
          const receipt = yield* parseDoc(stored.doc, "request receipt").pipe(
            Effect.mapError(malformed),
          );
          const result = asDoc(receipt["result"]);
          const receiptDraft = asString(result?.["draftId"]);
          if (result === undefined || receiptDraft === undefined) {
            return yield* malformed();
          }
          const current = yield* ownedDraft(ctx.db, receiptDraft, accountId);
          const plainSharing =
            grants.length === 0 &&
            workspace === null &&
            visibility === null &&
            tags === null &&
            favorite === null;
          let legacyMatch = false;
          if (plainSharing && extraPages.length === 0 && slug === null) {
            const eligibleForFirst =
              accountId === "local" &&
              result["versionId"] === undefined &&
              description === null &&
              Object.values(metadata).every((value) => value === null || value === undefined);
            legacyMatch = legacyFingerprints(
              { indexHtml, filename, draftId, accountId, description, metadata },
              eligibleForFirst,
            ).includes(asString(receipt["fingerprint"]) ?? "");
          }
          if (receipt["fingerprint"] !== fingerprint && !legacyMatch) {
            return yield* new IdempotencyConflict({
              message: "Request key was reused with a different payload.",
            });
          }
          const replayed: Doc = { ...result };
          const currentSlug = current["slug"] ?? null;
          const publicUrl = `${baseUrl}/d/${truthy(currentSlug) ? String(currentSlug) : draftIdOf(current)}`;
          replayed["slug"] = currentSlug;
          replayed["publicUrl"] = publicUrl;
          replayed["rawUrl"] = `${publicUrl}/raw`;
          if (Array.isArray(replayed["pages"])) {
            replayed["pages"] = replayed["pages"].flatMap((item: unknown) => {
              const page = asDoc(item);
              const path = asString(page?.["path"]);
              return page === undefined || path === undefined
                ? []
                : [{ ...page, url: `${publicUrl}/${path}` }];
            });
          }
          return {
            kind: "done" as const,
            doc: {
              ...replayed,
              created: false,
              replayed: true,
              unchanged: truthy(result["unchanged"]),
            } as Doc,
          };
        }
      }

      // --- Load or create ---
      const creating = !truthy(resolvedId);
      if (!creating && resolvedId !== null && !(yield* draftIdTaken(ctx.db, resolvedId))) {
        return yield* new NotFoundError({ message: DRAFT_NOT_FOUND });
      }
      let targetId = creating ? "" : (resolvedId ?? "");
      if (creating) {
        targetId = newId();
        while (
          (yield* draftIdTaken(ctx.db, targetId)) ||
          (yield* findBySlug(ctx.db, targetId)) !== undefined
        ) {
          targetId = newId();
        }
      }
      const existingRow = creating
        ? undefined
        : yield* ctx.db.get<{ readonly doc: string }>("SELECT doc FROM drafts WHERE draft_id = ?", [
            targetId,
          ]);
      const draft: Doc = existingRow === undefined ? {} : yield* decodeDraft(existingRow.doc);
      const draftExists = existingRow !== undefined;
      const latestVersion = asInt(draft["latestVersionNumber"]) ?? 0;
      const rows = draftExists ? yield* versionRows(ctx.db, targetId) : new Map<number, Doc>();
      const records = draftExists
        ? yield* versionRecords(ctx, draft, rows)
        : new Map<number, Doc>();
      const latestRecord = latestVersion > 0 ? records.get(latestVersion) : undefined;
      let latestHash: unknown = null;
      if (latestRecord !== undefined) {
        latestHash = truthy(latestRecord["contentHash"])
          ? latestRecord["contentHash"]
          : (asInt(latestRecord["pageCount"]) || 1) === 1
            ? (latestRecord["fileSha256"] ?? null)
            : null;
      } else if (draftExists) {
        latestHash = draft["fileSha256"] ?? null;
      }
      const unchanged = !creating && latestHash === contentHash;
      const effectiveSlug = truthy(slug) ? slug : (draft["slug"] ?? null);
      const publicUrl = `${baseUrl}/d/${truthy(effectiveSlug) ? String(effectiveSlug) : targetId}`;
      const title = titleFromHtml(indexHtml, asString(orElse(filename, draft["filename"])));
      const stamp = yield* nowIso;
      const indexSha = sha256Text(indexHtml);

      let version: number;
      let versionId: string;
      let stored: Doc;
      // Version rows reference the draft row, so they are written after `saveDraftRow`.
      const pendingVersions: Array<readonly [number, Doc]> = [];
      const blobWrites: Array<{ readonly ref: string; readonly text: string }> = [];
      if (unchanged) {
        version = latestVersion;
        versionId =
          latestRecord !== undefined && truthy(latestRecord["versionId"])
            ? String(latestRecord["versionId"])
            : `legacy-${version}`;
        stored = {
          ...draft,
          title,
          slug: effectiveSlug,
          publicUrl,
          description: cleanText(description, 1000) ?? draft["description"] ?? null,
          ...(workspace !== null ? { workspace } : {}),
          ...(visibility !== null ? { visibility } : {}),
          ...repoFields(metadata, draft),
        };
      } else {
        if (latestVersion >= MAX_VERSION_NUMBER) {
          return yield* new StorageError({
            message: "Draft has reached the maximum version number.",
          });
        }
        version = latestVersion + 1;
        versionId = newId();
        const authenticated = accountId !== "anonymous";
        const externalHosts = new Set<string>();
        let indexHasScript = false;
        const pageRecords: Array<Doc> = [];
        for (const page of pages) {
          const checked = checkOf(page, input.validation);
          for (const host of checked.externalImageHosts) {
            externalHosts.add(host);
          }
          if (page.path === "index.html") {
            indexHasScript = checked.hasScripts;
          }
          pageRecords.push({
            path: page.path,
            fileSha256: sha256Text(page.html),
            fileSize: checked.bytes,
            title: checked.title,
            hasInlineScript: checked.hasScripts,
            allowInlineScript: checked.hasScripts && authenticated,
          });
        }
        const versionEntry: Doc = {
          ...metadata,
          ...audit,
          versionId,
          versionNumber: version,
          createdAt: stamp,
          fileSize: totalBytes,
          fileSha256: indexSha,
          contentHash,
          filename,
          hasInlineScript: indexHasScript,
          allowInlineScript: indexHasScript && authenticated,
          externalImageHosts: sortedUnique(externalHosts),
          pageCount: pages.length,
          eventType: creating ? "draft.created" : "draft.updated",
        };
        if (multiPage) {
          versionEntry["pages"] = pageRecords;
        }
        // Objects are stored after this planning pass and before the metadata rows commit.
        const objectPath = yield* ctx.blobs.ref(targetId, version, "index.html");
        blobWrites.push({ ref: objectPath, text: indexHtml });
        for (const page of extraPages) {
          blobWrites.push({
            ref: yield* ctx.blobs.ref(targetId, version, page.path),
            text: page.html,
          });
        }
        // Legacy files that had no row become rows now, as Python persists `versions`.
        for (const [number, record] of records) {
          if (!rows.has(number)) {
            pendingVersions.push([number, record]);
          }
        }
        pendingVersions.push([version, versionEntry]);
        const storedWorkspace = workspace ?? (creating ? (input.defaultWorkspace ?? null) : null);
        stored = {
          ...draft,
          draftId: targetId,
          slug: effectiveSlug,
          title,
          filename,
          latestVersionNumber: version,
          currentObject: objectPath,
          fileSha256: indexSha,
          createdAt: orElse(draft["createdAt"], stamp),
          updatedAt: stamp,
          publicUrl,
          accountId,
          description: cleanText(description, 1000) ?? draft["description"] ?? null,
          ...(storedWorkspace !== null ? { workspace: storedWorkspace } : {}),
          ...(visibility !== null ? { visibility } : {}),
          ...repoFields(metadata, draft),
        };
      }

      if (tags !== null) {
        stored["tags"] = tags;
      }
      if (favorite === true) {
        stored["favoritedAt"] = orElse(stored["favoritedAt"], stamp);
      } else if (favorite === false) {
        stored["favoritedAt"] = null;
      }
      const searchBody = extractPagesText(
        [...pages]
          .sort(
            (a, b) =>
              Number(a.path !== "index.html") - Number(b.path !== "index.html") ||
              compareText(a.path, b.path),
          )
          .map((page) => page.html),
      );

      const versionUrl = `${baseUrl}/d/${targetId}/v/${version}${multiPage ? "/" : ""}`;
      const result: Doc = {
        draftId: targetId,
        slug: effectiveSlug,
        title,
        versionNumber: version,
        publicUrl,
        rawUrl: `${publicUrl}/raw`,
        versionUrl,
        versionId,
        fileSha256: indexSha,
        contentHash,
        totalBytes,
        unchanged,
        requestId: audit["requestId"] ?? null,
        ...(multiPage
          ? {
              pages: pages.map((page) => ({ path: page.path, url: `${publicUrl}/${page.path}` })),
            }
          : {}),
        ...(Object.hasOwn(metadata, "theme") ? { theme: metadata["theme"] } : {}),
      };

      // The row writes. They run at once when nothing is stored, else after the objects are.
      const commit: Effect.Effect<Doc, UpsertError> = Effect.gen(function* () {
        yield* saveDraftRow(ctx.db, stored);
        for (const [number, record] of pendingVersions) {
          yield* insertVersionRow(ctx.db, targetId, number, record);
        }
        yield* syncTagRows(ctx.db, targetId, tags ?? tagsOf(stored));
        yield* indexDraft(ctx.db, stored, searchBody);
        if (requestKey !== null) {
          yield* ctx.db.run(
            "INSERT INTO idempotency_keys (request_key, fingerprint, doc) VALUES (?, ?, ?)",
            [requestKey, fingerprint, docJson({ fingerprint, result })],
          );
          yield* ctx.db.run(
            "DELETE FROM idempotency_keys WHERE seq <= (SELECT seq FROM idempotency_keys" +
              " ORDER BY seq DESC LIMIT 1 OFFSET ?)",
            [MAX_IDEMPOTENCY_RECEIPTS],
          );
        }
        if (grants.length > 0) {
          const grantedAt = yield* nowIso;
          for (const grant of grants) {
            yield* ctx.db.run(
              "INSERT INTO draft_grants (draft_id, principal_type, principal_value, role," +
                " granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)" +
                " ON CONFLICT (draft_id, principal_type, principal_value)" +
                " DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by",
              [targetId, grant.type, grant.value.toLowerCase(), grant.role, accountId, grantedAt],
            );
          }
        }
        return { ...result, created: creating, replayed: false } as Doc;
      });
      if (blobWrites.length === 0) {
        return { kind: "done" as const, doc: yield* commit };
      }
      return {
        kind: "stored" as const,
        writes: blobWrites,
        commit,
        expect: {
          draftId: targetId,
          doc: existingRow?.doc ?? null,
          requestKey,
          slug,
          slugOwner: slugDraft === undefined ? null : draftIdOf(slugDraft),
        },
      };
    }),
  );

const tagsOf = (doc: Doc): ReadonlyArray<string> =>
  Array.isArray(doc["tags"])
    ? doc["tags"].filter((tag): tag is string => typeof tag === "string")
    : [];
