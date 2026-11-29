/**
 * The web render layer: a byte-exact port of `tailplan_web/render.py`. Every function is pure and
 * returns HTML text. Sessions, drafts and sharing payloads are plain JSON objects.
 */
export { renderDashboard, type DashboardOptions } from "./dashboard-view.ts";
export { THEME_COLORS, THEMES, WEB_CSS } from "./css.ts";
export {
  csrfField,
  externalLink,
  renderLogin,
  sharingBadges,
  webPage,
  type LoginOptions,
  type WebPageOptions,
} from "./page.ts";
export {
  CONNECT_SPEC_DEFAULTS,
  connectCommands,
  connectSpecs,
  renderActivate,
  renderConnect,
  renderDetail,
  renderKey,
  renderKeys,
  type ActivateOptions,
  type ConnectOptions,
  type DetailOptions,
  type KeysOptions,
} from "./pages.ts";
export { esc, type Json, type NowInput } from "./pyx.ts";
export {
  renderSharePage,
  renderSharing,
  renderShareSummary,
  SHARE_ACCESS_LABELS,
  shareAccessOptions,
  shareBackLabel,
  VISIBILITY_LABELS,
  type SharePageOptions,
  type SharingOptions,
} from "./share-view.ts";
