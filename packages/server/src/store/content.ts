/**
 * Shared rules of content blobs: the lease clock and the reference count.
 *
 * Content columns (`leased_until`, `trashed_at`, `expires_at`, `created_at` of content tables) hold
 * Unix seconds. A blob row is kept while `ref_count > 0` or while its lease has not run out.
 */

/** Seconds a fresh upload is protected before a draft names it. */
export const LEASE_SECONDS = 3600;

/** The Unix second of a clock reading in milliseconds. */
export const toSeconds = (millis: number): number => Math.floor(millis / 1000);

/**
 * The number of rows that name one blob: file and media drafts, site assets and derivatives. It has
 * three `?` marks, one per table, and every one takes the same SHA-256.
 */
export const REF_COUNT_SQL =
  "((SELECT COUNT(*) FROM drafts WHERE sha256 = ?) + (SELECT COUNT(*) FROM draft_assets WHERE sha256 = ?) + (SELECT COUNT(*) FROM draft_derivatives WHERE sha256 = ?))";
