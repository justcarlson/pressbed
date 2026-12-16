/**
 * Create or update a draft (`Store.upsert` in `tailplan_server.py`).
 *
 * One transaction holds the whole call. `BEGIN IMMEDIATE` takes the write lock first, so two
 * processes that upload with the same request key or slug cannot both pass the checks. Page files
 * are written before the rows, as in Python; a failed transaction leaves only unused, immutable
 * version files.
 */
import { Clock, Duration, Effect, Predicate } from "effect";
import type { HeroCandidate } from "@pressbed/core/hero-image";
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
import { extractPagesText } from "./search-text.ts";
import type { Doc } from "./util.ts";
import {
  asDoc,
  asInt,
  asString,
  asStringArray,
  asText,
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
import { setDraftHero, uploadHeroStamp } from "./hero-index.ts";
import {
  accountOf,
  decodeDraft,
  draftIdOf,
  draftIdTaken,
  draftKind,
  findBySlug,
  indexDraft,
  insertVersionRow,
  malformed,
  normalizeTagList,
  ownedDraft,
  pagesOf,
  saveDraftRow,
  stampField,
  syncTagRows,
  trimSlash,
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
  /** The `X-Pressbed-Agent` and `X-Pressbed-Source` values, kept as provenance and never for access. */
  readonly agent?: string | null | undefined;
  readonly source?: string | null | undefined;
  /** The hero image of the Markdown source, used when the rendered page has none of its own. */
  readonly markdownHero?: HeroCandidate | undefined;
}

export type UpsertError =
  | StorageError
  | NotFoundError
  | InvalidInput
  | PermissionDenied
  | ConflictError
  | IdempotencyConflict;

const REPO_FIELDS = ["repoHost", "repoOrg", "repoName"] as const;
const MAX_IDEMPOTENCY_RECEIPTS = 4096;

const repoFields = (metadata: Doc, draft: Doc): Doc =>
  Object.fromEntries(
    REPO_FIELDS.map((field) => [field, orElse(metadata[field], draft[field])] as const),
  );

/** The fields whose value is not `null`, in order. */
const present = (fields: Doc): Doc =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));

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
    const agent = cleanText(input.agent, 200) ?? null;
    const source = cleanText(input.source, 64) ?? null;

    if (Predicate.isNotNullish(input.favorite) && !Predicate.isBoolean(input.favorite)) {
      return yield* new InvalidInput({ message: "favorite must be true or false." });
    }
    const favorite = Predicate.isBoolean(input.favorite) ? input.favorite : null;
    const tags = Predicate.isNullish(input.tags) ? null : yield* normalizeTagList(input.tags);

    const pages: ReadonlyArray<PageInput> = input.files?.map((page) => ({
      path: page.path,
      html: page.html,
    })) ?? [{ path: "index.html", html: input.html ?? "" }];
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

    // The plan reads the rows inside one transaction. It returns the finished result, or the
    // objects to store and the row writes to commit after them.
    const plan: Effect.Effect<Planned, UpsertError> = ctx.db.tx(
      Effect.gen(function* () {
        if (slug !== null && (yield* draftIdTaken(ctx.db, slug))) {
          return yield* new ConflictError({
            message: `The custom URL "${slug}" conflicts with an existing draft ID.`,
          });
        }
        const slugDraft = slug ? yield* findBySlug(ctx.db, slug) : undefined;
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
        if (resolvedId) {
          yield* ownedDraft(ctx.db, resolvedId, accountId);
        }
        const rawKey = input.requestKey;
        const scopedKey = (key: string) =>
          accountId === "local" ? key : sha256Text(`${accountId}:${key}`);
        const requestKey = rawKey ? scopedKey(rawKey) : null;
        const fingerprint = sha256Text(
          fingerprintText({
            html: extraPages.length === 0 ? indexHtml : null,
            contentHash: extraPages.length > 0 ? contentHash : null,
            filename,
            draftId,
            slug,
            accountId,
            description,
            metadata,
            ...(grants.length > 0 ? { grants } : {}),
            ...present({ workspace, visibility, tags, favorite }),
          }),
        );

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
            const legacy = { html: indexHtml, filename, draftId };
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
              const full = { ...legacy, accountId, description, metadata };
              legacyMatch = (eligibleForFirst ? [legacy, full] : [full])
                .map((payload) => sha256Text(fingerprintText(payload)))
                .includes(asText(receipt["fingerprint"]));
            }
            if (receipt["fingerprint"] !== fingerprint && !legacyMatch) {
              return yield* new IdempotencyConflict({
                message: "Request key was reused with a different payload.",
              });
            }
            const currentSlug = current["slug"] ?? null;
            const publicUrl = `${baseUrl}/d/${truthy(currentSlug) ? String(currentSlug) : draftIdOf(current)}`;
            const pages = pagesOf(result).map(({ path, page }) => ({
              ...page,
              url: `${publicUrl}/${path}`,
            }));
            return {
              kind: "done" as const,
              doc: {
                ...result,
                slug: currentSlug,
                publicUrl,
                rawUrl: `${publicUrl}/raw`,
                ...(Array.isArray(result["pages"]) ? { pages } : {}),
                created: false,
                replayed: true,
                unchanged: truthy(result["unchanged"]),
              } as Doc,
            };
          }
        }

        // --- Load or create ---
        const creating = !resolvedId;
        if (resolvedId && !(yield* draftIdTaken(ctx.db, resolvedId))) {
          return yield* new NotFoundError({ message: "Draft not found." });
        }
        let targetId = resolvedId || newId();
        while (
          creating &&
          ((yield* draftIdTaken(ctx.db, targetId)) ||
            (yield* findBySlug(ctx.db, targetId)) !== undefined)
        ) {
          targetId = newId();
        }
        const existingRow = creating
          ? undefined
          : yield* ctx.db.get<{ readonly doc: string }>(
              "SELECT doc FROM drafts WHERE draft_id = ?",
              [targetId],
            );
        const draft: Doc = existingRow === undefined ? {} : yield* decodeDraft(existingRow.doc);
        if (draftKind(draft) !== "doc") {
          return yield* new ConflictError({
            message: "That draft holds a file, not a page. Upload a page to a new draft.",
            code: "kind_mismatch",
          });
        }
        const draftExists = existingRow !== undefined;
        const latestVersion = asInt(draft["latestVersionNumber"]) ?? 0;
        const rows = draftExists ? yield* versionRows(ctx.db, targetId) : new Map<number, Doc>();
        const records = draftExists
          ? yield* versionRecords(ctx, draft, rows)
          : new Map<number, Doc>();
        const latestRecord = latestVersion > 0 ? records.get(latestVersion) : undefined;
        // A legacy single-page version has no content hash: its index file hash stands in for it.
        const singlePage = (asInt(latestRecord?.["pageCount"]) || 1) === 1;
        const latestHash =
          latestRecord === undefined
            ? (draft["fileSha256"] ?? null)
            : orElse(latestRecord["contentHash"], singlePage ? latestRecord["fileSha256"] : null);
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
        const blobWrites: Array<BlobWrite> = [];
        if (unchanged) {
          version = latestVersion;
          versionId = truthy(latestRecord?.["versionId"])
            ? String(latestRecord?.["versionId"])
            : `legacy-${version}`;
          stored = {
            ...draft,
            title,
            slug: effectiveSlug,
            publicUrl,
            description: cleanText(description, 1000) ?? draft["description"] ?? null,
            ...present({ workspace, visibility }),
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
          const checked = pages.map((page) => ({ page, check: checkOf(page, input.validation) }));
          const indexChecks = checked.filter(({ page }) => page.path === "index.html");
          const indexHasScript = indexChecks.at(-1)?.check.hasScripts ?? false;
          const pageRecords = checked.map(({ page, check }) => ({
            path: page.path,
            fileSha256: sha256Text(page.html),
            fileSize: check.bytes,
            title: check.title,
            hasInlineScript: check.hasScripts,
            allowInlineScript: check.hasScripts && authenticated,
          }));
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
            externalImageHosts: sortedUnique(
              checked.flatMap(({ check }) => check.externalImageHosts),
            ),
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
          pendingVersions.push(...[...records].filter(([number]) => !rows.has(number)), [
            version,
            versionEntry,
          ]);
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
            ...present({ workspace: storedWorkspace, visibility }),
            ...repoFields(metadata, draft),
          };
        }

        if (tags !== null) {
          stored["tags"] = tags;
        }
        if (favorite !== null) {
          stored = stampField(stored, "favoritedAt", favorite, stamp);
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
          if (!unchanged) {
            // The hero is found with the page, so a card never waits for a re-index.
            yield* setDraftHero(
              ctx.db,
              targetId,
              uploadHeroStamp(indexHtml, input.markdownHero, indexSha),
            );
          }
          if (agent !== null || source !== null) {
            yield* ctx.db.run(
              "UPDATE drafts SET provenance_agent = COALESCE(?, provenance_agent)," +
                " provenance_source = COALESCE(?, provenance_source) WHERE draft_id = ?",
              [agent, source, targetId],
            );
          }
          yield* Effect.forEach(pendingVersions, ([number, record]) =>
            insertVersionRow(ctx.db, targetId, number, record),
          );
          yield* syncTagRows(ctx.db, targetId, tags ?? asStringArray(stored["tags"]));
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
            yield* Effect.forEach(grants, (grant) =>
              ctx.db.run(
                "INSERT INTO draft_grants (draft_id, principal_type, principal_value, role," +
                  " granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)" +
                  " ON CONFLICT (draft_id, principal_type, principal_value)" +
                  " DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by",
                [targetId, grant.type, grant.value.toLowerCase(), grant.role, accountId, grantedAt],
              ),
            );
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
          const stored = yield* Effect.reduce(
            planned.writes,
            () => true,
            (ok, write) => (ok ? storeObject(ctx, write) : Effect.succeed(false)),
          );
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
const storeObject = (ctx: DraftsCtx, write: BlobWrite): Effect.Effect<boolean, StorageError> =>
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
    const receipt =
      expect.requestKey === null
        ? undefined
        : yield* ctx.db.get<{ readonly doc: string }>(
            "SELECT doc FROM idempotency_keys WHERE request_key = ?",
            [expect.requestKey],
          );
    const owner = expect.slug === null ? undefined : yield* findBySlug(ctx.db, expect.slug);
    return (
      (row?.doc ?? null) === expect.doc &&
      receipt === undefined &&
      (expect.slug === null || (owner === undefined ? null : draftIdOf(owner)) === expect.slugOwner)
    );
  });

interface BlobWrite {
  readonly ref: string;
  readonly text: string;
}

type Planned =
  | { readonly kind: "done"; readonly doc: Doc }
  | {
      readonly kind: "stored";
      readonly writes: ReadonlyArray<BlobWrite>;
      readonly expect: Expectation;
      readonly commit: Effect.Effect<Doc, UpsertError>;
    };
