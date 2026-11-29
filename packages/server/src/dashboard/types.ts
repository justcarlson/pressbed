/**
 * JSON shapes that the dashboard script and the server exchange.
 *
 * `dashboard.ts` runs in the browser and imports these as types only, so the bundle has no imports.
 */

/** Every JSON reply may carry `ok` and `error`. A reply with `ok: false` is a failure. */
export interface ApiReply {
  readonly ok?: boolean;
  readonly error?: string;
}

export type Theme = "light" | "dark" | "system";

/** Body of POST `/dashboard/theme`. The script adds `csrf`. */
export interface ThemeRequest {
  readonly theme: Theme;
}

/** The actions that POST `/dashboard/bulk` takes. */
export type BulkAction = "favorite" | "unfavorite" | "archive" | "unarchive" | "add_tag";

/** Body of POST `/dashboard/bulk`. The script adds `csrf`. */
export interface BulkRequest {
  readonly draftIds: ReadonlyArray<string>;
  readonly action: BulkAction;
  readonly tag?: string | undefined;
}

/** One draft in a bulk reply, in its state after the action. */
export interface BulkDraft {
  readonly draftId: string;
  readonly favorite: boolean;
  readonly archived: boolean;
}

export interface BulkReply extends ApiReply {
  readonly count: number;
  readonly drafts: ReadonlyArray<BulkDraft>;
}

/** Body of POST on a suggestion form (`add_tag`). */
export interface AddTagRequest {
  readonly add_tag: string;
}

/** One row of the JSON dashboard (`GET /dashboard?format=json`). */
export interface SearchDraft {
  readonly draftId: string;
  readonly description?: string;
  readonly snippet?: string;
}

export interface SearchReply extends ApiReply {
  readonly view: string;
  readonly ranked: boolean;
  readonly sort: string;
  readonly drafts: ReadonlyArray<SearchDraft>;
}

/** One grant in a sharing reply. */
export interface ShareGrant {
  readonly type: string;
  readonly value: string;
  readonly role: string;
  readonly displayName?: string;
}

/** The sharing JSON (`GET .../sharing?format=json` and every sharing POST). */
export interface ShareReply extends ApiReply {
  readonly panelHtml: string;
  readonly copyNote?: string;
  readonly audienceSummary?: string;
  readonly visibility: string;
  readonly workspace: string;
  readonly grants?: ReadonlyArray<ShareGrant>;
}

/** Body of a sharing POST. A change of access or workspace carries one key. A grant carries a type, value and role. */
export type ShareRequest = Readonly<Record<string, string | undefined>>;
