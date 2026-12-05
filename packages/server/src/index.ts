/**
 * `@pressbed/server` public API: the SQLite `Store`, RBAC policy and auth config, and the rate and
 * miss limiters. The HTTP layer (Wave 3B) builds on these.
 */
export {
  ConflictError,
  IdempotencyConflict,
  InvalidInput,
  NotFoundError,
  PermissionDenied,
  PolicyLimit,
  PolicyLoadError,
  StorageError,
  type StoreError,
} from "./store/errors.ts";
export { LIMITS, MissLimiter, RateLimiter } from "./store/limiters.ts";
export type { MissLimiterShape, RateLimiterShape } from "./store/limiters.ts";
export {
  AuthConfig,
  RBACPolicy,
  ROLE_RANK,
  VISIBILITY_RANK,
  WORKSPACE_ROLE_NAMES,
  audienceSummary,
  canPublish,
  draftRole,
  draftWorkspace,
  effectiveVisibility,
  normalizePrincipalValue,
  publishWorkspaces,
  sharedRole,
  workspaceAllowed,
} from "./store/rbac.ts";
export type { Grant, Identity, ResolveClaims, ResolvedRoles } from "./store/rbac.ts";
export { SCHEMA_VERSION } from "./store/schema.ts";
export { Store } from "./store/store.ts";
export type { AuditCall, StoreShape } from "./store/store.ts";
export type { UpsertInput } from "./store/upsert.ts";
export type { Doc } from "./store/util.ts";
export { RELEASE, healthcheck, main, run } from "./cli.ts";
export { ConfigError, loadConfig } from "./http/config.ts";
export type { ServerConfig } from "./http/config.ts";
export {
  DEFAULT_PREVIEW_CARD_CAPACITY,
  PREVIEW_CARD_RENDERER_VERSION,
  PreviewCard,
  PreviewCardKey,
} from "./http/preview-card.ts";
export type {
  PreviewCardInput,
  PreviewCardOptions,
  PreviewCardShape,
  PreviewRendererVersion,
} from "./http/preview-card.ts";
export { ListenerError, serve } from "./http/server.ts";
