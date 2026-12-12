/**
 * The runtime-neutral contract between the HTTP routes and the public-share service.
 *
 * The routes import only this file. The Node service (`public-share.ts`) implements it with
 * `@pressbed/public-share`, which needs `node:fs`. A Worker host has no service and passes
 * `publicShare: undefined`, so every external-share route answers as disabled there.
 */
import type { Effect } from "effect";

export type ShareMode = "e2ee" | "public";
export type ShareHostKey = "s" | "share";
export type ShareStatus = "active" | "revoking" | "tombstoned" | "dropped";
export type JobStatus = "pending" | "running" | "succeeded" | "failed";
export type JobKind = "create" | "revoke" | "revoke-draft" | "sweep";

/** One internet link of a draft, as the Share panel lists it. It never holds a key. */
export interface PublicShareItem {
  readonly shareId: string;
  readonly mode: ShareMode;
  readonly hostKey: ShareHostKey;
  readonly host: string;
  /** The site path, such as `s/<id>` or `p/<slug>/`. */
  readonly path: string;
  /** The full URL of a public page. An encrypted link has none: its key is not stored. */
  readonly url: string | null;
  readonly slug: string | null;
  readonly status: ShareStatus;
  readonly draftVersion: number | null;
  readonly publishedAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly hasPassphrase: boolean;
}

/** One finding of the pre-scan. It never holds the matched text. */
export interface ScanFinding {
  readonly rule: string;
  readonly kind: "credential" | "topology";
  readonly hash8: string;
  readonly line: number;
  readonly page: string;
  /** `<rule>:<hash8>`, the token that acknowledges a topology finding. */
  readonly token: string;
}

export interface CreateRequest {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly title: string;
  readonly pages: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly mode: ShareMode;
  readonly hostKey: ShareHostKey;
  readonly ttl: string;
  readonly passphrase?: string | undefined;
  readonly slug?: string | undefined;
  readonly replace: boolean;
  readonly allowedFindings: ReadonlyArray<string>;
  readonly accountId: string;
  /** Runs once the share is live, outside the request: the audit row. */
  readonly onCreated: (share: PublicShareItem) => Effect.Effect<void>;
}

/** The synchronous answer to a create: a job, or the reason it never started. */
export type CreateOutcome =
  | { readonly _tag: "Started"; readonly jobId: string }
  | { readonly _tag: "Blocked"; readonly findings: ReadonlyArray<ScanFinding> }
  | {
      readonly _tag: "Refused";
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

export interface RevokeRequest {
  readonly draftId: string;
  readonly shareId: string;
  readonly accountId: string;
  readonly onRevoked: (share: PublicShareItem) => Effect.Effect<void>;
}

export type RevokeOutcome =
  | { readonly _tag: "Started"; readonly jobId: string }
  | {
      readonly _tag: "Refused";
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

/** The sweep and job metrics an admin sees. */
export interface SweepMetrics {
  readonly expired: number;
  readonly dropped: number;
  readonly pending: number;
  readonly active: number;
  readonly tombstones: number;
  readonly expiredSweptTotal: number;
}

/** What a poll returns. `oneTimeUrl` is present on the first succeeded poll of an e2ee create only. */
export interface JobView {
  readonly jobId: string;
  readonly kind: JobKind;
  readonly status: JobStatus;
  readonly share?: PublicShareItem | undefined;
  readonly oneTimeUrl?: string | undefined;
  readonly code?: string | undefined;
  readonly error?: string | undefined;
  readonly metrics?: SweepMetrics | undefined;
}

/** Who may read a job. An admin job has no draft. */
export interface JobScope {
  readonly draftId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly admin?: boolean | undefined;
}

export interface PublicShareShape {
  readonly hosts: { readonly s: string; readonly share: string };
  /** The active and revoking shares of one draft, newest first. */
  readonly listForDraft: (draftId: string) => Effect.Effect<ReadonlyArray<PublicShareItem>>;
  /** True while a share is active or revoking, a share job has not ended, or the ledger is unreadable. */
  readonly hasLiveShares: Effect.Effect<boolean>;
  /** Pre-scan, then queue the publish. Never runs the deployment in the request fiber. */
  readonly create: (request: CreateRequest) => Effect.Effect<CreateOutcome>;
  readonly revoke: (request: RevokeRequest) => Effect.Effect<RevokeOutcome>;
  /** Queue the revoke of every live share of a deleted draft. */
  readonly revokeForDraft: (draftId: string) => Effect.Effect<void>;
  readonly sweep: Effect.Effect<RevokeOutcome>;
  /** The job, when it exists, is in scope and has not aged out. */
  readonly job: (jobId: string, scope: JobScope) => Effect.Effect<JobView | undefined>;
}

/** The budget of deployments per calendar month (UTC). Cloudflare allows 500. */
export const MONTHLY_DEPLOY_BUDGET = 420;
/** Create and revoke calls per account per hour. */
export const PUBLIC_SHARE_RATE_LIMIT = 20;
export const PUBLIC_SHARE_RATE_WINDOW = 3600;

/** The caller may publish to the internet: an instance admin or the bootstrap key, never passive. */
export const canExternalShare = (who: Readonly<Record<string, unknown>>): boolean =>
  who["passive"] !== true && (who["instanceRole"] === "admin" || who["apiKeyId"] === "bootstrap");

/** The draft roles that may manage internet links. */
export const EXTERNAL_SHARE_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);

export const JOB_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
export const SHARE_ID_PATH_RE = /^[A-Za-z0-9_-]{22}$/;
