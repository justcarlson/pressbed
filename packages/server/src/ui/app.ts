/**
 * `ManagementApp`: the one component behind the dashboard, the keys page, the activate page and the
 * command palette. The server renders it from `AppProps`; the browser hydrates the same props.
 * Everything outside the view goes through the `Browser` service, so tests swap in a fake.
 */
import { type Context, Effect, Layer, Predicate, Schema } from "effect";
import * as Stream from "effect/Stream";
import { fromEffect } from "effect/Stream";
import { Command, Component, Subscription } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { Toaster } from "effect/ui/kit";
import { PbToastHost } from "../design-system/index.ts";
import { Browser, type BrowserApi } from "./browser.ts";
import {
  cacheGet,
  cachePut,
  claim,
  currentEpoch,
  evictAll,
  isFresh,
  isStale,
  mutate,
  release,
  resetCache,
} from "./cache.ts";
import {
  type ConfirmedQuery,
  Model,
  Msg,
  UploadStatus,
  Refresh,
  UndoAction,
  type UndoEntry,
} from "./messages.ts";
import {
  AppProps,
  type Chrome,
  DashboardData,
  DetailData,
  dashPath,
  defaultDirection,
  type Draft,
  draftPath,
  isProcessing,
  Layout,
  MANIFEST_PAGE,
  ViewerData,
  normalizeDashboard,
  normalizeFindings,
  normalizePublicSharing,
  normalizeSharing,
  openHref,
  type DashQuery,
  pageCountOf,
  pageOf,
  pageSizeOf,
  pathPrefix,
  Page,
  openUrlOf,
  type PublicSharing,
  queryOf,
  queryOfPath,
  type Theme,
} from "./model.ts";
import {
  findDraft,
  type PaletteItem,
  paletteItems,
  type Removed,
  removedOf,
  removeLocal,
  restoreLocal,
  rowOrder,
  setDisabledLocal,
  starCached,
  toggleStarLocal,
  withPage,
  withQuery,
} from "./state.ts";
import { connectPage } from "./connect.ts";
import { detailPage } from "./detail.ts";
import { BANNER_KEY, composerHost, pickValue, sharePage } from "./share.ts";
import { viewerPage } from "./viewer.ts";
import { activatePage, dashboardPage, keysPage, palette, shell } from "./views.ts";

/**
 * The page scrolling 12px or more under an open anchored overlay. The key names the overlay, so
 * switching overlays restarts it. It sleeps 250ms on the Clock before it listens, so the scroll
 * that brought the trigger into view as the overlay opened does not close it.
 */
const pageScroll = (key: string) =>
  Subscription.make(
    `scroll:${key}`,
    fromEffect(
      Effect.gen(function* () {
        yield* Effect.sleep("250 millis");
        const events = yield* HtmlSubscription.GlobalEvents;
        const from = typeof window === "undefined" ? 0 : window.scrollY;
        // One message ends it: `ScrolledPage` shuts the overlay, which drops this Subscription.
        return yield* Effect.callback<Msg>((resume) => {
          let stopped = false;
          const stop = (): void => {
            if (stopped) return;
            stopped = true;
            remove();
          };
          const remove = events.listen("window", "scroll", { capture: false }, (payload) => {
            if (Math.abs((payload as { readonly top: number }).top - from) >= 12) {
              stop();
              resume(Effect.succeed(Msg.ScrolledPage()));
            }
          });
          return Effect.sync(stop);
        });
      }),
    ),
  );

// ---------------------------------------------------------------------------------------------
// Commands. Each one returns the app's own message, `Msg.Ignored` when nothing needs to follow.
// ---------------------------------------------------------------------------------------------

/** A command handler that also gets one service, such as `Browser` or `Toaster`. */
const handler = <I, S, A, R>(
  service: Context.Key<I, S>,
  handle: (args: A, service: S) => R,
): Effect.Effect<(args: A) => R, never, I> =>
  Effect.map(service, (live) => (args: A) => handle(args, live));

/** Run `effect` for what it does to the page, then answer `Msg.Ignored`. */
const done = (effect: Effect.Effect<unknown>): Effect.Effect<Msg> =>
  Effect.as(effect, Msg.Ignored());

/** How a load leaves the address bar: a new history entry, the same one with a new path, or alone. */
const Nav = Schema.Literals(["push", "replace", "none"]);
type Nav = typeof Nav.Type;

/** Move the address bar to `path`, for an answer that came from the cache. */
export class UpdateUrl extends Command.Service<UpdateUrl>()("pressbed/ui/UpdateUrl", {
  args: { path: Schema.String, push: Schema.Boolean },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ path, push }, browser) =>
      done(
        push && browser.pushUrl !== undefined ? browser.pushUrl(path) : browser.replaceUrl(path),
      ),
    ),
  );
}

const fetchDashboard = (
  { json, page, nav, background }: LoadArgs,
  browser: BrowserApi,
): Effect.Effect<Msg> =>
  Effect.gen(function* () {
    const epoch = currentEpoch();
    const raw = yield* browser.getJson(json);
    if (raw === undefined) {
      return background
        ? Msg.Ignored()
        : Msg.FailedQuery({ message: "Could not load drafts. Try again.", path: json });
    }
    const data = normalizeDashboard(raw);
    cachePut(json, data, epoch);
    // The address bar moves in `LoadedDashboard`, and only if this answer is still the open query.
    return Msg.LoadedDashboard({ data, path: json, url: page, nav, background, epoch });
  });

const LOAD_ARGS = {
  json: Schema.String,
  page: Schema.String,
  nav: Nav,
  background: Schema.Boolean,
};
type LoadArgs = Schema.Struct.Type<typeof LOAD_ARGS>;

/** Fetch a query. A new load cancels the one before it, and the browser drops that request. */
export class LoadDashboard extends Command.Service<LoadDashboard>()("pressbed/ui/LoadDashboard", {
  args: LOAD_ARGS,
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(handler(Browser, fetchDashboard));
}

/**
 * A quiet refresh of the open query. It has its own lane, so it never cancels a click's load, it
 * never shows a failure, and it leaves the address bar alone.
 */
export class RefreshDashboard extends Command.Service<RefreshDashboard>()(
  "pressbed/ui/RefreshDashboard",
  { args: LOAD_ARGS, success: Msg, mode: "switch" },
) {
  static readonly layer = this.toLayer(handler(Browser, fetchDashboard));
}

/** Fetch a query ahead of the click that will want it. It touches no state and no address. */
export class PrefetchDashboard extends Command.Service<PrefetchDashboard>()(
  "pressbed/ui/PrefetchDashboard",
  { args: { json: Schema.String }, success: Msg },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ json }, browser) =>
      Effect.gen(function* () {
        if (isFresh(json) || !claim(json)) return Msg.Ignored();
        const epoch = currentEpoch();
        const raw = yield* browser
          .getJson(json)
          .pipe(Effect.ensuring(Effect.sync(() => release(json))));
        if (raw !== undefined) cachePut(json, normalizeDashboard(raw), epoch);
        return Msg.Ignored();
      }),
    ),
  );
}

export class Debounce extends Command.Service<Debounce>()("pressbed/ui/Debounce", {
  args: { seq: Schema.Number },
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ seq }): Effect.Effect<Msg> =>
      Effect.sleep("200 millis").pipe(Effect.as(Msg.SettledSearch({ seq }))),
    ),
  );
}

/**
 * A change the list already shows. `previous` is the list before it; a failed post puts it back,
 * and `refresh` says what a good post still has to fetch.
 */
export class PostAction extends Command.Service<PostAction>()("pressbed/ui/PostAction", {
  args: {
    path: Schema.String,
    csrf: Schema.String,
    refresh: Refresh,
    previous: Schema.NullOr(DashboardData),
  },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ path, csrf, refresh, previous }, browser) =>
      browser
        .post(path, csrf)
        .pipe(Effect.map((ok) => Msg.FinishedPost({ ok, refresh, previous }))),
    ),
  );
}

export class PostBulk extends Command.Service<PostBulk>()("pressbed/ui/PostBulk", {
  args: {
    ids: Schema.Array(Schema.String),
    action: UndoAction,
    csrf: Schema.String,
    refresh: Refresh,
    previous: Schema.NullOr(DashboardData),
  },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ ids, action, csrf, refresh, previous }, browser) =>
      browser
        .post("/dashboard/bulk", csrf, { draftIds: ids, action })
        .pipe(Effect.map((ok) => Msg.FinishedPost({ ok, refresh, previous }))),
    ),
  );
}

/** Keep the chosen layout where the next visit can read it: local storage and a cookie. */
export class RememberLayout extends Command.Service<RememberLayout>()(
  "pressbed/ui/RememberLayout",
  { args: { layout: Layout }, success: Msg },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ layout }, browser) =>
      done(browser.rememberLayout?.(layout) ?? Effect.void),
    ),
  );
}

export class SaveTheme extends Command.Service<SaveTheme>()("pressbed/ui/SaveTheme", {
  args: { theme: Schema.Literals(["system", "light", "dark"]), csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ theme, csrf }, browser) =>
      done(
        browser
          .applyTheme(theme)
          .pipe(
            Effect.andThen(
              csrf === "" ? Effect.void : browser.post("/dashboard/theme", csrf, { theme }),
            ),
          ),
      ),
    ),
  );
}

export class Go extends Command.Service<Go>()("pressbed/ui/Go", {
  args: { href: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ href }, browser) => done(browser.navigate(href))),
  );
}

export class FocusElement extends Command.Service<FocusElement>()("pressbed/ui/FocusElement", {
  args: { selector: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ selector }, browser) => done(browser.focus(selector))),
  );
}

export class BlurElement extends Command.Service<BlurElement>()("pressbed/ui/BlurElement", {
  args: { selector: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ selector }, browser) => done(browser.blur?.(selector) ?? Effect.void)),
  );
}

export class RevealElement extends Command.Service<RevealElement>()("pressbed/ui/RevealElement", {
  args: { selector: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ selector }, browser) => done(browser.reveal(selector))),
  );
}

export class CopyText extends Command.Service<CopyText>()("pressbed/ui/CopyText", {
  args: { text: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ text }, browser) =>
      browser.copy(text).pipe(Effect.map((ok) => Msg.CopiedLink({ ok }))),
    ),
  );
}

export class SignOut extends Command.Service<SignOut>()("pressbed/ui/SignOut", {
  args: { csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ csrf }, browser) =>
      done(
        browser
          .post("/auth/sign-out", csrf)
          .pipe(Effect.andThen(browser.navigate("/auth/sign-in"))),
      ),
    ),
  );
}

export class Notify extends Command.Service<Notify>()("pressbed/ui/Notify", {
  args: { id: Schema.String, title: Schema.String, type: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Toaster, ({ id, title, type }, toaster) => done(toaster.add({ id, title, type }))),
  );
}

/** A toast under the shared `copied` id, so a new one replaces the last. */
const copyToast = (title: string, type = "error") => Notify.make({ id: "copied", title, type });

export class DismissToast extends Command.Service<DismissToast>()("pressbed/ui/DismissToast", {
  args: { id: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Toaster, ({ id }, toaster) => done(toaster.close(id))),
  );
}

const flipped = (theme: "light" | "dark") => (theme === "light" ? "dark" : "light");

/** Flip the shown theme. Under "system" it reads which theme the page shows first. */
export class FlipTheme extends Command.Service<FlipTheme>()("pressbed/ui/FlipTheme", {
  args: {},
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, (_args: object, browser) =>
      browser.shownTheme.pipe(Effect.map((shown) => Msg.ChoseTheme({ theme: flipped(shown) }))),
    ),
  );
}

/** Enter on the cursor row, unless focus is on a control that handles Enter itself. */
export class OpenCursor extends Command.Service<OpenCursor>()("pressbed/ui/OpenCursor", {
  args: { href: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ href }, browser) =>
      done(
        browser.focusHandlesEnter.pipe(
          Effect.flatMap((handled) => (handled ? Effect.void : browser.navigate(href))),
        ),
      ),
    ),
  );
}

/** A draft detail change (with or without a JSON body), rolling back on failure. */
export class PostBody extends Command.Service<PostBody>()("pressbed/ui/PostBody", {
  args: {
    path: Schema.String,
    csrf: Schema.String,
    body: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    previous: DetailData,
  },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ path, csrf, body, previous }, browser) =>
      browser
        .post(path, csrf, body ?? undefined)
        .pipe(Effect.map((ok) => Msg.FinishedDetail({ ok, previous }))),
    ),
  );
}

/** A sharing change. The reply is the new sharing JSON. */
export class PostSharing extends Command.Service<PostSharing>()("pressbed/ui/PostSharing", {
  args: {
    path: Schema.String,
    csrf: Schema.String,
    body: Schema.Record(Schema.String, Schema.String),
  },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ path, csrf, body }, browser) =>
      browser
        .postJson(path, csrf, body)
        .pipe(
          Effect.map((raw) =>
            raw === undefined
              ? Msg.FailedRequest({ message: "That sharing change did not save. Try again." })
              : Msg.LoadedSharing({ sharing: normalizeSharing(raw) }),
          ),
        ),
    ),
  );
}

const draftAction = (id: string, action: string): string =>
  `/dashboard/drafts/${encodeURIComponent(id)}/${action}`;

/** Delete a draft, then go to the dashboard. */
export class DeleteDraft extends Command.Service<DeleteDraft>()("pressbed/ui/DeleteDraft", {
  args: { id: Schema.String, csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ id, csrf }, browser) =>
      browser
        .post(draftAction(id, "delete"), csrf)
        .pipe(
          Effect.flatMap((ok) =>
            ok
              ? done(browser.navigate("/dashboard"))
              : Effect.succeed(
                  Msg.FailedRequest({ message: "Pressbed could not delete the draft." }),
                ),
          ),
        ),
    ),
  );
}

/** Copy text for one copy button, which then shows "Copied". */
export class CopyKey extends Command.Service<CopyKey>()("pressbed/ui/CopyKey", {
  args: { key: Schema.String, text: Schema.String, note: Schema.optional(Schema.String) },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ key, text, note }, browser) =>
      browser
        .copy(text)
        .pipe(
          Effect.map((ok) =>
            note === undefined ? Msg.Copied({ key, ok }) : Msg.Copied({ key, ok, note }),
          ),
        ),
    ),
  );
}

/** Share a link through the browser's native share sheet. */
export class ShareLink extends Command.Service<ShareLink>()("pressbed/ui/ShareLink", {
  args: { title: Schema.String, url: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ title, url }, browser) =>
      browser.share({ title, url }).pipe(Effect.map((outcome) => Msg.FinishedShare({ outcome }))),
    ),
  );
}

/** "Copied" goes back to "Copy link" after 1.5 seconds. */
export class ResetCopy extends Command.Service<ResetCopy>()("pressbed/ui/ResetCopy", {
  args: { seq: Schema.Number },
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ seq }): Effect.Effect<Msg> =>
      Effect.sleep("1500 millis").pipe(Effect.as(Msg.ResetCopied({ seq }))),
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Internet links
// ---------------------------------------------------------------------------------------------

const publicSharesPath = (id: string): string => draftAction(id, "public-shares");

const field = (data: unknown, key: string): unknown =>
  Predicate.isObject(data) && !Array.isArray(data) ? Reflect.get(data, key) : undefined;

const textField = (data: unknown, key: string): string => {
  const value = field(data, key);
  return typeof value === "string" ? value : "";
};

const errorOf = (data: unknown, fallback: string): string => textField(data, "error") || fallback;

/** The poll interval and its cap: 800 polls is ten minutes. */
const POLL_EVERY = "750 millis";
const POLL_LIMIT = 800;

/** Pre-scan and queue a new internet link. */
export class CreatePublicShare extends Command.Service<CreatePublicShare>()(
  "pressbed/ui/CreatePublicShare",
  {
    args: {
      draftId: Schema.String,
      csrf: Schema.String,
      mode: Schema.String,
      host: Schema.String,
      ttl: Schema.String,
      passphrase: Schema.String,
      slug: Schema.String,
      replace: Schema.Boolean,
      allowedFindings: Schema.Array(Schema.String),
    },
    success: Msg,
  },
) {
  static readonly layer = this.toLayer(
    handler(Browser, (args, browser) =>
      Effect.gen(function* () {
        const body = {
          mode: args.mode,
          host: args.host,
          ttl: args.ttl,
          replace: args.replace,
          allowedFindings: args.allowedFindings,
          ...(args.mode === "e2ee" && args.passphrase !== ""
            ? { passphrase: args.passphrase }
            : {}),
          ...(args.mode === "public" && args.slug.trim() !== "" ? { slug: args.slug.trim() } : {}),
        };
        const reply = yield* browser.postJsonDetailed(
          publicSharesPath(args.draftId),
          args.csrf,
          body,
        );
        const jobId = textField(reply.data, "jobId");
        if (reply.status === 202 && jobId !== "") {
          return Msg.StartedPublicJob({ jobId, kind: "create", shareId: "" });
        }
        if (reply.status === 422 && textField(reply.data, "code") === "scan_blocked") {
          return Msg.BlockedPublic({
            findings: normalizeFindings(field(reply.data, "findings")),
            message: errorOf(reply.data, "The scanner blocked this link."),
          });
        }
        return Msg.FailedPublic({
          message: errorOf(reply.data, "Pressbed could not create the link. Try again."),
          shareId: "",
        });
      }),
    ),
  );
}

/** Poll a create or revoke job every 750ms until it ends. */
export class PollPublicJob extends Command.Service<PollPublicJob>()("pressbed/ui/PollPublicJob", {
  args: {
    draftId: Schema.String,
    jobId: Schema.String,
    kind: Schema.String,
    shareId: Schema.String,
  },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ draftId, jobId, kind, shareId }, browser) =>
      Effect.gen(function* () {
        const path = `${publicSharesPath(draftId)}/jobs/${encodeURIComponent(jobId)}`;
        for (let poll = 0; poll < POLL_LIMIT; poll++) {
          const reply = yield* browser.getJsonDetailed(path);
          // A network blip retries; a refusal ends the poll.
          if (!reply.ok && reply.status !== 0) {
            return Msg.FailedPublic({
              message: errorOf(reply.data, "Pressbed lost track of that job."),
              shareId,
            });
          }
          const status = textField(reply.data, "status");
          if (status === "succeeded" || status === "failed") {
            const rows = normalizePublicSharing({
              shares: [field(reply.data, "share")].filter(Predicate.isNotUndefined),
            });
            return Msg.FinishedPublicJob({
              kind,
              ok: status === "succeeded",
              shareId,
              share: rows?.shares[0] ?? null,
              oneTimeUrl: textField(reply.data, "oneTimeUrl"),
              error: errorOf(reply.data, "The job failed. Try again."),
            });
          }
          yield* Effect.sleep(POLL_EVERY);
        }
        return Msg.FailedPublic({
          message: "This is taking longer than usual. Reload to see the result.",
          shareId,
        });
      }),
    ),
  );
}

/** Queue the revoke of one internet link. */
export class RevokePublicShare extends Command.Service<RevokePublicShare>()(
  "pressbed/ui/RevokePublicShare",
  {
    args: { draftId: Schema.String, shareId: Schema.String, csrf: Schema.String },
    success: Msg,
  },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ draftId, shareId, csrf }, browser) =>
      browser
        .postJsonDetailed(
          `${publicSharesPath(draftId)}/${encodeURIComponent(shareId)}/revoke`,
          csrf,
          {},
        )
        .pipe(
          Effect.map((reply) => {
            const jobId = textField(reply.data, "jobId");
            return reply.status === 202 && jobId !== ""
              ? Msg.StartedPublicJob({ jobId, kind: "revoke", shareId })
              : Msg.FailedPublic({
                  message: errorOf(reply.data, "Pressbed could not revoke the link. Try again."),
                  shareId,
                });
          }),
        ),
    ),
  );
}

/** Reload the draft's internet links. */
export class LoadPublicShares extends Command.Service<LoadPublicShares>()(
  "pressbed/ui/LoadPublicShares",
  { args: { draftId: Schema.String }, success: Msg, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ draftId }, browser) =>
      browser.getJsonDetailed(publicSharesPath(draftId)).pipe(
        Effect.map((reply) => {
          const publicSharing = reply.ok ? normalizePublicSharing(reply.data) : null;
          return publicSharing === null ? Msg.Ignored() : Msg.LoadedPublic({ publicSharing });
        }),
      ),
    ),
  );
}

/** Warn before the page unloads while a one-time link is uncopied. */
export class SetBeforeUnload extends Command.Service<SetBeforeUnload>()(
  "pressbed/ui/SetBeforeUnload",
  { args: { active: Schema.Boolean }, success: Msg },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ active }, browser) => done(browser.setBeforeUnload(active))),
  );
}

/** Select an element's text, so the person can copy it by hand. */
export class SelectText extends Command.Service<SelectText>()("pressbed/ui/SelectText", {
  args: { selector: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ selector }, browser) => done(browser.selectText(selector))),
  );
}

/** Save the grid or list choice of this account. */
export class SavePrefs extends Command.Service<SavePrefs>()("pressbed/ui/SavePrefs", {
  args: { layout: Layout, csrf: Schema.String },
  success: Msg,
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ layout, csrf }, browser) =>
      done(csrf === "" ? Effect.void : browser.post("/dashboard/prefs", csrf, { layout })),
    ),
  );
}

/** Send one picked file: hash it, send the missing bytes, make the draft. */
export class UploadFile extends Command.Service<UploadFile>()("pressbed/ui/UploadFile", {
  args: { id: Schema.String, file: Schema.instanceOf(File), csrf: Schema.String },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ id, file, csrf }, browser) =>
      browser
        .uploadFile(file, csrf)
        .pipe(Effect.map((outcome) => Msg.UploadedFile({ id, ...outcome }))),
    ),
  );
}

/** The state change of a file: trash it, bring it back, delete it for good, or index it again. */
export const FileAction = Schema.Literals(["trash", "restore", "purge", "reindex"]);

export class ApplyFileAction extends Command.Service<ApplyFileAction>()(
  "pressbed/ui/ApplyFileAction",
  {
    args: {
      ref: Schema.String,
      action: FileAction,
      csrf: Schema.String,
      refresh: Refresh,
      previous: Schema.NullOr(DashboardData),
    },
    success: Msg,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ ref, action, csrf, refresh, previous }, browser) =>
      browser
        .api(
          action === "purge" ? "DELETE" : "POST",
          `/api/drafts/${encodeURIComponent(ref)}/${action}`,
          csrf,
        )
        .pipe(
          Effect.map((reply) =>
            action === "reindex"
              ? Msg.Reindexed({ ok: reply.ok })
              : Msg.FinishedPost({ ok: reply.ok, refresh, previous }),
          ),
        ),
    ),
  );
}

/** One more page of a site's file list. */
export class LoadManifest extends Command.Service<LoadManifest>()("pressbed/ui/LoadManifest", {
  args: { ref: Schema.String, offset: Schema.Number, csrf: Schema.String },
  success: Msg,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    // The session bridge wants the token on every `/api` call, a GET too.
    handler(Browser, ({ ref, offset, csrf }, browser) =>
      browser
        .api(
          "GET",
          `/api/drafts/${encodeURIComponent(ref)}/files?offset=${offset}&limit=${MANIFEST_PAGE}`,
          csrf,
        )
        .pipe(
          Effect.map((reply) => {
            const data = reply.data;
            const files =
              Predicate.isObject(data) && Array.isArray(data["files"]) ? data["files"] : null;
            if (!reply.ok || files === null) return Msg.FailedFiles({ offset });
            return Msg.LoadedFiles({
              offset,
              total: Predicate.isObject(data)
                ? Number(data["total"] ?? files.length)
                : files.length,
              files: files.flatMap((entry: unknown) =>
                Predicate.isObject(entry) && typeof entry["path"] === "string"
                  ? [{ path: entry["path"], size: Number(entry["sizeBytes"] ?? 0) }]
                  : [],
              ),
            });
          }),
        ),
    ),
  );
}

/** A tag change on the viewer. The reply tells the page to keep it or roll it back. */
export class PostViewerBody extends Command.Service<PostViewerBody>()(
  "pressbed/ui/PostViewerBody",
  {
    args: {
      path: Schema.String,
      csrf: Schema.String,
      body: Schema.Record(Schema.String, Schema.String),
      previous: ViewerData,
    },
    success: Msg,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    handler(Browser, ({ path, csrf, body, previous }, browser) =>
      browser.post(path, csrf, body).pipe(Effect.map((ok) => Msg.FinishedViewer({ ok, previous }))),
    ),
  );
}

/** The pipeline fields of `GET /api/drafts/<ref>`, as a message. `Ignored` for a bad answer. */
const pipelineMessage = (raw: unknown): Msg => {
  const root = Predicate.isObject(raw) ? raw : undefined;
  const draft = root !== undefined && Predicate.isObject(root["draft"]) ? root["draft"] : root;
  if (draft === undefined || typeof draft["pipelineStatus"] !== "string") return Msg.Ignored();
  const derivatives = Predicate.isObject(draft["derivatives"]) ? draft["derivatives"] : {};
  const urlOf = (kind: string): string => {
    const item = derivatives[kind];
    return Predicate.isObject(item) && typeof item["url"] === "string" ? item["url"] : "";
  };
  return Msg.LoadedPipeline({
    status: draft["pipelineStatus"],
    done: Number(draft["pipelineDone"] ?? 0),
    total: Number(draft["pipelineTotal"] ?? 0),
    autoSummary: typeof draft["autoSummary"] === "string" ? draft["autoSummary"] : "",
    transcript: typeof draft["transcript"] === "string" ? draft["transcript"] : "",
    posterUrl: urlOf("poster") || urlOf("thumb"),
    shotUrl: urlOf("site_shot"),
  });
};

/** Every Command layer. They need `Browser` and `Toaster`. */
export const ManagementCommands = Layer.mergeAll(
  LoadDashboard.layer,
  RefreshDashboard.layer,
  PrefetchDashboard.layer,
  UpdateUrl.layer,
  RememberLayout.layer,
  Debounce.layer,
  PostAction.layer,
  PostBulk.layer,
  SaveTheme.layer,
  Go.layer,
  FocusElement.layer,
  BlurElement.layer,
  RevealElement.layer,
  CopyText.layer,
  SignOut.layer,
  Notify.layer,
  DismissToast.layer,
  FlipTheme.layer,
  OpenCursor.layer,
  PostBody.layer,
  PostSharing.layer,
  DeleteDraft.layer,
  CopyKey.layer,
  ShareLink.layer,
  ResetCopy.layer,
  CreatePublicShare.layer,
  PollPublicJob.layer,
  RevokePublicShare.layer,
  LoadPublicShares.layer,
  SetBeforeUnload.layer,
  SelectText.layer,
  SavePrefs.layer,
  UploadFile.layer,
  ApplyFileAction.layer,
  LoadManifest.layer,
  PostViewerBody.layer,
);

// ---------------------------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------------------------

export const emptyData: DashboardData = {
  view: "active",
  q: "",
  sort: "updated",
  direction: "desc",
  group: "time",
  tag: "",
  repo: "",
  counts: {
    active: 0,
    favorites: 0,
    living: 0,
    shared: 0,
    archived: 0,
    docs: 0,
    files: 0,
    media: 0,
    sites: 0,
    deleted: 0,
  },
  processing: 0,
  tags: [],
  repos: [],
  favorites: [],
  drafts: [],
  total: 0,
  offset: 0,
  limit: null,
  hasMore: false,
};

/** A fresh composer: every field back to its default. */
const COMPOSER_RESET = {
  composer: "",
  publicHost: "",
  publicTtl: "14d",
  passphrase: "",
  showPassphrase: false,
  publicSlug: "",
  publicReplace: false,
  publicAck: false,
  findings: [],
  findingsMode: "",
  topoAck: false,
  publicError: "",
} as const satisfies Partial<Model>;

const initialModel = (props: AppProps): Model => {
  const data = Page.is("Dashboard")(props.page) ? props.page.data : emptyData;
  const detail = Page.is("Detail")(props.page) ? props.page.detail : null;
  const sharing =
    detail !== null
      ? detail.sharing
      : Page.is("Share")(props.page)
        ? props.page.share.sharing
        : null;
  return {
    data,
    confirmedQuery: null,
    theme: props.chrome.theme,
    search: data.q,
    seq: 0,
    loading: false,
    notice: "",
    selected: [],
    cursor: "",
    account: false,
    filter: false,
    display: false,
    rowMenu: "",
    palette: false,
    query: "",
    highlighted: "",
    undos: [],
    toastSeq: 0,
    detail,
    sharing,
    shareOpen: false,
    moreMenu: false,
    deleteOpen: false,
    deleteText: "",
    auditVersion: 0,
    copied: "",
    copySeq: 0,
    canShare: false,
    tagInput: "",
    inviteOpen: false,
    inviteInput: "",
    invitePick: null,
    inviteRole: "viewer",
    openSelect: "",
    connectTab: "npx",
    busy: false,
    shareTab: Page.is("Share")(props.page) ? props.page.share.tab : "tailnet",
    ...COMPOSER_RESET,
    publicBusy: false,
    banner: null,
    revokeConfirm: "",
    revoking: [],
    layout: props.chrome.layout,
    uploadOpen: false,
    uploads: [],
    uploadSeq: 0,
    purgeConfirm: "",
    viewer: Page.is("Viewer")(props.page) ? props.page.viewer : null,
    viewerTab: "details",
    speed: 1,
    zoom: 100,
    filesPage: 0,
    filesLoading: false,
    filesFailedAt: -1,
    reindexing: false,
    siteState: "loading",
    brokenImages: [],
  };
};

type U = Component.Update<Model, Msg, never, AppProps>;

/** How long a live site frame may take to fire `load` before its screenshot shows instead. */
const SITE_LOAD_TIMEOUT = "12 seconds";

/** The key of `data`'s query in the cache, and the request that fetches it. */
const jsonOf = (data: DashboardData): string => dashPath(queryOf(data), "json");

const loadArgs = (data: DashboardData, nav: Nav, background: boolean) => ({
  json: jsonOf(data),
  page: dashPath(queryOf(data)),
  nav,
  background,
});

/** Fetch the open query again, quietly, and swap it in when it lands. */
const backgroundLoad = (data: DashboardData) => RefreshDashboard.make(loadArgs(data, "none", true));

/** `data` showing the query `query` names. */
const dataFor = (data: DashboardData, query: DashQuery): DashboardData =>
  withPage(
    {
      ...data,
      limit: query.limit,
      view: query.view,
      q: query.q,
      sort: query.sort,
      direction: query.direction,
      group: query.group,
      tag: query.tag,
      repo: query.repo,
    },
    query.page,
  );

/** `data` back on the query `confirmed` names. */
const restoreQuery = (data: DashboardData, { page, ...rest }: ConfirmedQuery): DashboardData =>
  withPage(withQuery(data, rest), page);

/**
 * Show the query of `data`. A cached answer swaps in at once, and a stale one is fetched again in
 * the background. Without one, the rows stay on screen, dimmed, while the new ones load.
 */
const visit = ($: U, data: DashboardData, nav: Nav, extra: Partial<Model> = {}) => {
  const json = jsonOf(data);
  const hit = cacheGet(json);
  if (hit !== undefined) {
    const shown: DashboardData = {
      ...hit.data,
      counts: $.model.data.counts,
      processing: $.model.data.processing,
    };
    return $.evolve({
      ...extra,
      data: shown,
      confirmedQuery: null,
      loading: false,
      selected: [],
      cursor: "",
      notice: "",
    }).run(
      ...(nav === "none"
        ? []
        : [UpdateUrl.make({ path: dashPath(queryOf(data)), push: nav === "push" })]),
      ...(isStale(hit) ? [backgroundLoad(data)] : []),
    );
  }
  // Keep the first server-confirmed query across rapid in-flight switches until a load settles.
  const confirmedQuery = $.model.confirmedQuery ?? queryOf($.model.data);
  return $.evolve({
    ...extra,
    data,
    confirmedQuery,
    loading: true,
    selected: [],
    cursor: "",
    notice: "",
  }).run(LoadDashboard.make(loadArgs(data, nav, false)));
};

/** A new query: its first page. */
const requery = (
  $: U,
  change: Partial<
    Pick<DashboardData, "view" | "q" | "sort" | "direction" | "group" | "tag" | "repo">
  >,
  extra: Partial<Model> = {},
  nav: Nav = "replace",
) => visit($, withQuery($.model.data, change), nav, extra);

/** The open view's tab. Below 1024px the tabs scroll, so it is brought into view. */
const ACTIVE_VIEW_TAB = '.pb-view-tab[aria-current="page"]';

/** The list a person pages through. A page change brings its top into view. */
const LIST_TOP = ".pb-list";

/** A change the list shows already: cached answers are old now, and the open page is current. */
const remember = (data: DashboardData): void => {
  evictAll();
  cachePut(jsonOf(data), data);
};

/** What a good post still owes the list once its change is on screen. */
const settled = ($: U, refresh: typeof Refresh.Type) => {
  const data = $.model.data;
  if (refresh === "none") return $.model;
  if (refresh === "reload") return $.run(backgroundLoad(data));
  const last = pageCountOf(data);
  // The page emptied under a person on a later page: go to the last page that exists.
  if (data.drafts.length === 0 && data.offset > 0) {
    return visit($, withPage(data, last), "replace");
  }
  const expected = Math.min(pageSizeOf(data), Math.max(0, data.total - data.offset));
  return data.drafts.length < expected ? $.run(backgroundLoad(data)) : $.model;
};

const CLOSED = { palette: false, query: "", highlighted: "" } as const;

/** Every popover that anchors to the page, all closed. Spread it first to open one and shut its peers. */
const PEER_POPOVERS = {
  account: false,
  filter: false,
  display: false,
  rowMenu: "",
  moreMenu: false,
} as const;

/** Open the popover `key` and shut its peers, or close just `key`. */
const peer = (key: "account" | "filter" | "display" | "moreMenu", open: boolean) => {
  const flag: Partial<Record<typeof key, boolean>> = { [key]: open };
  return open ? { ...PEER_POPOVERS, ...flag } : flag;
};

/** Undo toasts kept at once. Older entries have closed toasts. */
const UNDO_LIMIT = 10;

const undoToast = (id: string, ids: ReadonlyArray<string>, action: UndoAction) => ({
  id,
  title: `${action === "archive" ? "Archived" : "Unarchived"} ${ids.length} ${
    ids.length === 1 ? "draft" : "drafts"
  }`,
  type: "undo",
});

/**
 * Archive or unarchive `ids` now, post it, and offer an Undo toast. `removed` holds the drafts the
 * change took off the list, so an Undo can put them back without a fetch.
 */
const undoable = (
  $: U,
  ids: ReadonlyArray<string>,
  action: UndoAction,
  change: Partial<Model>,
  removed: Removed = { drafts: [], order: [] },
) => {
  const seq = $.model.toastSeq + 1;
  const entry: UndoEntry = {
    toastId: `undo:${seq}`,
    ids: [...ids],
    action,
    path: jsonOf($.model.data),
    drafts: [...removed.drafts],
    order: [...removed.order],
  };
  const onList = Page.is("Dashboard")($.props.page);
  return $.evolve({
    ...change,
    undos: [...$.model.undos, entry].slice(-UNDO_LIMIT),
    toastSeq: seq,
  }).run(
    Notify.make(undoToast(entry.toastId, ids, action)),
    PostBulk.make({
      ids,
      action,
      csrf: $.props.chrome.csrf,
      refresh: onList ? "fill" : "none",
      previous: onList ? $.model.data : null,
    }),
  );
};

const moveToArchive = (
  $: U,
  ids: ReadonlyArray<string>,
  action: UndoAction,
  extra: Partial<Model> = {},
) => {
  if (ids.length === 0) return $.model;
  // Keep the keyboard cursor on a row that survives: the next one, else the previous one.
  const order = rowOrder($.model.data, $.props.chrome.now).map((draft) => draft.draftId);
  const removed = new Set(ids);
  const index = order.indexOf($.model.cursor);
  const cursor =
    index < 0 || !removed.has($.model.cursor)
      ? $.model.cursor
      : (order.slice(index + 1).find((id) => !removed.has(id)) ??
        order
          .slice(0, index)
          .reverse()
          .find((id) => !removed.has(id)) ??
        "");
  const data = removeLocal($.model.data, ids, action);
  remember(data);
  return undoable(
    $,
    ids,
    action,
    { ...extra, data, cursor, selected: [] },
    removedOf($.model.data, ids),
  );
};

const archiveOne = ($: U, draft: Draft) =>
  moveToArchive(
    $,
    [draft.draftId],
    draft.archived || $.model.data.view === "archived" ? "unarchive" : "archive",
  );

const absoluteLink = (chrome: Chrome, draft: Draft): string =>
  draft.kind === "doc" && draft.shareUrl !== ""
    ? draft.shareUrl
    : `${chrome.baseUrl.replace(/\/$/, "")}${openUrlOf(draft)}`;

const starStep = ($: U, id: string) => {
  const draft = findDraft($.model.data, id);
  if (draft === undefined) return $.model;
  const data = toggleStarLocal($.model.data, id);
  mutate((cached) => starCached(cached, draft));
  cachePut(jsonOf(data), data);
  return $.evolve({ data }).run(
    PostAction.make({
      path: draftAction(id, draft.favorite ? "unfavorite" : "favorite"),
      csrf: $.props.chrome.csrf,
      // Unstarring on Favorites takes a row off the list, so the page may need to step back or fill.
      refresh: $.model.data.view === "favorites" && draft.favorite ? "fill" : "none",
      previous: $.model.data,
    }),
  );
};

/** `selected` with `id` in it when `on`, without it otherwise. */
const toggled = (selected: ReadonlyArray<string>, id: string, on: boolean) =>
  selected.includes(id) === on
    ? selected
    : on
      ? [...selected, id]
      : selected.filter((item) => item !== id);

const chooseItem = ($: U, item: PaletteItem) => {
  const closed = $.evolve({ ...CLOSED });
  if (item.kind === "link") return closed.run(Go.make({ href: item.target }));
  if (item.kind === "draft") {
    const draft = findDraft($.model.data, item.target);
    return closed.run(
      Go.make({ href: draft === undefined ? draftPath(item.target) : draftPath(draft.draftId) }),
    );
  }
  if (item.kind === "theme") {
    const theme = item.target as Theme;
    return closed.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.chrome.csrf }));
  }
  return closed.run(SignOut.make({ csrf: $.props.chrome.csrf }));
};

const cursorDraft = (model: Model): Draft | undefined =>
  model.cursor === "" ? undefined : findDraft(model.data, model.cursor);

const rowSelector = (id: string): string => `[data-draft-id="${id.replaceAll('"', '\\"')}"]`;

const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
const MAX_TAGS_PER_DRAFT = 10;

/** The draft page: flip a local field, then post the change with rollback on failure. */
const detailStep = (
  $: U,
  change: Partial<DetailData>,
  action: string,
  body?: Readonly<Record<string, string>>,
  extra: Partial<Model> = {},
) => {
  const detail = $.model.detail;
  if (detail === null) return $.model;
  const path = draftAction(detail.draftId, action);
  return $.evolve({
    ...extra,
    notice: "",
    detail: { ...detail, ...change },
    moreMenu: false,
    openSelect: "",
  }).run(
    PostBody.make({
      path,
      csrf: $.props.chrome.csrf,
      body: body === undefined ? null : body,
      previous: detail,
    }),
  );
};

/** The viewer: change the tag list now, post it, and roll back on failure. */
const viewerTagStep = (
  $: U,
  viewer: ViewerData,
  tags: ReadonlyArray<string>,
  body: Readonly<Record<string, string>>,
  extra: Partial<Model> = {},
) =>
  $.evolve({ ...extra, notice: "", viewer: { ...viewer, tags } }).run(
    PostViewerBody.make({
      path: draftAction(viewer.draftId, "tags"),
      csrf: $.props.chrome.csrf,
      body,
      previous: viewer,
    }),
  );

/** Trash or restore a file: take it off the list, or flip it in the viewer, then post it. */
const fileState = ($: U, id: string, action: "trash" | "restore", extra: Partial<Model> = {}) => {
  const csrf = $.props.chrome.csrf;
  const viewer = $.model.viewer;
  if (viewer !== null && viewer.draftId === id) {
    return $.evolve({
      ...extra,
      viewer: { ...viewer, trashed: action === "trash" },
      notice: "",
    }).run(
      ApplyFileAction.make({ ref: viewer.draftId, action, csrf, refresh: "none", previous: null }),
    );
  }
  // The immutable id, never the slug: a trashed file's slug may name a live draft by now.
  const data = removeLocal($.model.data, [id], action);
  remember(data);
  return $.evolve({ ...extra, data }).run(
    ApplyFileAction.make({ ref: id, action, csrf, refresh: "fill", previous: $.model.data }),
  );
};

/** Archive or unarchive the open draft, with an Undo toast. */
const archiveDetail = ($: U, action: UndoAction) => {
  const detail = $.model.detail;
  if (detail === null) return $.model;
  return undoable($, [detail.draftId], action, {
    detail: { ...detail, archived: action === "archive" },
    moreMenu: false,
    openSelect: "",
  });
};

/** The draft the share panel changes. */
const sharingDraft = (model: Model): string =>
  model.sharing?.draftId ?? model.detail?.draftId ?? "";

const shareStep = (
  $: U,
  action: string,
  body: Readonly<Record<string, string>>,
  extra: Partial<Model> = {},
) => {
  const id = sharingDraft($.model);
  if (id === "") return $.model;
  return $.evolve({ ...extra, busy: true, openSelect: "" }).run(
    PostSharing.make({ path: draftAction(id, action), csrf: $.props.chrome.csrf, body }),
  );
};

/** The model with a new internet links block, in the panel and on the draft page. */
const withPublic = (model: Model, publicSharing: PublicSharing): Partial<Model> => {
  if (model.sharing === null) return {};
  const sharing = { ...model.sharing, publicSharing };
  return model.detail === null ? { sharing } : { sharing, detail: { ...model.detail, sharing } };
};

/** An encrypted link on screen that the person has not copied yet. */
export const uncopiedKey = (model: Model): boolean =>
  model.banner !== null && model.banner.mode === "e2ee" && !model.banner.copied;

const BANNER_SELECTOR = ".pb-public-url";

const createStep = ($: U) => {
  const model = $.model;
  const id = sharingDraft(model);
  const block = model.sharing?.publicSharing ?? null;
  const mode = model.composer;
  const disabled = model.detail?.disabled ?? block?.disabled ?? false;
  if (
    id === "" ||
    block === null ||
    !block.enabled ||
    mode === "" ||
    model.publicBusy ||
    disabled
  ) {
    return model;
  }
  if (mode === "public" && !model.publicAck) {
    return $.evolve({ publicError: "Confirm that anyone with the link can read this page." });
  }
  // Only topology findings of an encrypted link can be acknowledged, and only after a block.
  const allowedFindings =
    mode === "e2ee" && model.findingsMode === "e2ee" && model.topoAck
      ? model.findings.filter((item) => item.kind === "topology").map((item) => item.token)
      : [];
  return $.evolve({ publicBusy: true, publicError: "" }).run(
    CreatePublicShare.make({
      draftId: id,
      csrf: $.props.chrome.csrf,
      mode,
      host: composerHost(block, mode, model.publicHost),
      ttl: model.publicTtl,
      passphrase: mode === "e2ee" ? model.passphrase : "",
      slug: mode === "public" ? model.publicSlug : "",
      replace: mode === "public" && model.publicReplace,
      allowedFindings,
    }),
  );
};

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

export const ManagementApp = Html.component({
  name: "ManagementApp",
  props: AppProps,
  model: Model,
  message: Msg,
})
  .make({
    init: ($) => {
      const model = initialModel($.props);
      // Each mount starts a cache of its own, seeded with the page the server drew.
      resetCache();
      if (Page.is("Dashboard")($.props.page)) cachePut(jsonOf(model.data), model.data);
      // A page opened on a tab past the first (a link to Shared, say) scrolls the tab row to it.
      return model.data.view === "active"
        ? $.set(model)
        : $.set(model).run(RevealElement.make({ selector: ACTIVE_VIEW_TAB }));
    },
    update: {
      Ignored: ($) => $.model,

      // Palette
      // A confirm dialog blocks the palette. Anything else gives way to it.
      OpenedPalette: ($) =>
        $.model.deleteOpen
          ? $.model
          : $.evolve({
              ...PEER_POPOVERS,
              palette: true,
              query: "",
              highlighted: "",
              shareOpen: false,
              auditVersion: 0,
              openSelect: "",
              inviteOpen: false,
            }),
      ClosedPalette: ($) => $.evolve({ ...CLOSED }),
      EditedPalette: ($, { value }) => $.evolve({ query: value }),
      HighlightedPalette: ($, { value }) => $.evolve({ highlighted: value ?? "" }),
      PickedPalette: ($, { value }) => {
        const items = paletteItems($.props.chrome, $.model.data, $.model.theme, $.model.query);
        const item = items.find((entry) => entry.value === value);
        return item === undefined ? $.evolve({ ...CLOSED }) : chooseItem($, item);
      },

      // Overlays
      // Opening one popover closes its peers, so two never stack.
      SetAccount: ($, { open }) => $.evolve(peer("account", open)),
      SetFilter: ($, { open }) => $.evolve(peer("filter", open)),
      SetDisplay: ($, { open }) => $.evolve(peer("display", open)),
      // An anchored overlay never outlives the page scrolling under it. Selects live in a modal that
      // scrolls itself, and a dialog or the invite combobox must survive the keyboard's scroll.
      ScrolledPage: ($) => $.evolve(PEER_POPOVERS),
      SetRowMenu: ($, { id, open }) =>
        $.evolve(
          open
            ? { ...PEER_POPOVERS, rowMenu: id }
            : { rowMenu: $.model.rowMenu === id ? "" : $.model.rowMenu },
        ),
      ChoseTheme: ($, { theme }) =>
        $.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.chrome.csrf })),
      ToggledTheme: ($) => {
        if ($.model.theme === "system") return $.run(FlipTheme.make({}));
        const theme = flipped($.model.theme);
        return $.evolve({ theme }).run(SaveTheme.make({ theme, csrf: $.props.chrome.csrf }));
      },

      // Query
      EditedSearch: ($, { value }) =>
        $.evolve({ search: value, seq: $.model.seq + 1 }).run(
          Debounce.make({ seq: $.model.seq + 1 }),
        ),
      SettledSearch: ($, { seq }) =>
        seq !== $.model.seq || $.model.search.trim() === $.model.data.q
          ? $.model
          : requery($, { q: $.model.search.trim() }),
      // The phone keyboard's Search key: fetch now, then drop focus so the keyboard closes.
      SubmittedSearch: ($) => {
        const blur = BlurElement.make({ selector: "#pb-search" });
        const q = $.model.search.trim();
        return q === $.model.data.q ? $.run(blur) : requery($, { q }).run(blur);
      },
      ChoseView: ($, { view }) =>
        requery($, { view }, {}, "push").run(RevealElement.make({ selector: ACTIVE_VIEW_TAB })),
      ChosePage: ($, { page }) => {
        const target = Math.min(Math.max(1, page), pageCountOf($.model.data));
        return target === pageOf($.model.data)
          ? $.model
          : visit($, withPage($.model.data, target), "push").run(
              RevealElement.make({ selector: LIST_TOP }),
            );
      },
      // Back or Forward: the address bar already holds the query, so show it and leave it alone.
      Popped: ($, { path }) => {
        if (!Page.is("Dashboard")($.props.page)) return $.model;
        const query = queryOfPath(path);
        const data = dataFor($.model.data, query);
        return jsonOf(data) === jsonOf($.model.data)
          ? $.model
          : visit($, data, "none", { search: query.q });
      },
      PrefetchView: ($, { view }) => {
        const data = withQuery($.model.data, { view });
        return view === $.model.data.view || isFresh(jsonOf(data))
          ? $.model
          : $.run(PrefetchDashboard.make({ json: jsonOf(data) }));
      },
      PrefetchPage: ($, { page }) => {
        const target = Math.min(Math.max(1, page), pageCountOf($.model.data));
        const data = withPage($.model.data, target);
        return target === pageOf($.model.data) || isFresh(jsonOf(data))
          ? $.model
          : $.run(PrefetchDashboard.make({ json: jsonOf(data) }));
      },
      ChoseSort: ($, { sort }) => requery($, { sort, direction: defaultDirection(sort) }),
      ChoseDirection: ($, { direction }) => requery($, { direction }),
      ChoseGroup: ($, { group }) => requery($, { group }),
      ChoseTag: ($, { tag }) => requery($, { tag }),
      ChoseRepo: ($, { repo }) => requery($, { repo }),
      ClearedFilters: ($) =>
        requery($, { q: "", tag: "", repo: "" }, { search: "", seq: $.model.seq + 1 }),
      // An answer applies only to the query it was asked for. A quiet refresh also waits for no
      // change to have come after it began.
      LoadedDashboard: ($, { data, path, url, nav, background, epoch }) => {
        if (path !== jsonOf($.model.data) || (background && epoch !== currentEpoch())) {
          return $.model;
        }
        const next = $.evolve({ data, confirmedQuery: null, loading: false });
        return nav === "none" || background
          ? next
          : next.run(UpdateUrl.make({ path: url, push: nav === "push" }));
      },
      ImageFailed: ($, { draftId }) =>
        $.model.brokenImages.includes(draftId)
          ? $.model
          : $.evolve({ brokenImages: [...$.model.brokenImages, draftId] }),
      FailedQuery: ($, { message, path }) =>
        path !== jsonOf($.model.data)
          ? $.model
          : $.model.confirmedQuery === null
            ? $.evolve({ loading: false, notice: message })
            : $.evolve({
                data: restoreQuery($.model.data, $.model.confirmedQuery),
                search: $.model.confirmedQuery.q,
                confirmedQuery: null,
                loading: false,
                notice: message,
              }),
      FailedRequest: ($, { message }) => $.evolve({ loading: false, busy: false, notice: message }),

      // Rows
      ToggledStar: ($, { id }) => {
        const detail = $.model.detail;
        if (detail === null || !Page.is("Detail")($.props.page)) return starStep($, id);
        return detailStep(
          $,
          { favorite: !detail.favorite },
          detail.favorite ? "unfavorite" : "favorite",
        );
      },
      ToggledSelect: ($, { id, checked }) =>
        $.evolve({ selected: toggled($.model.selected, id, checked) }),
      ClearedSelection: ($) => $.evolve({ selected: [] }),
      RequestedArchive: ($, { ids }) => moveToArchive($, ids, "archive"),
      RequestedUnarchive: ($, { ids }) => moveToArchive($, ids, "unarchive"),
      Undid: ($, { toastId }) => {
        const undo = $.model.undos.find((entry) => entry.toastId === toastId);
        if (undo === undefined) return $.run(DismissToast.make({ id: toastId }));
        const detail = $.model.detail;
        const inverse = undo.action === "archive" ? "unarchive" : "archive";
        const rest = { undos: $.model.undos.filter((entry) => entry.toastId !== toastId) };
        const csrf = $.props.chrome.csrf;
        if (detail !== null) {
          return $.evolve({
            ...rest,
            detail: { ...detail, archived: undo.action !== "archive" },
          }).run(
            DismissToast.make({ id: toastId }),
            PostBulk.make({
              ids: undo.ids,
              action: inverse,
              csrf,
              refresh: "none",
              previous: null,
            }),
          );
        }
        // The drafts the change took off this page come back at once, in their old places. Another
        // query cannot show them, so it reloads instead.
        const back =
          undo.drafts.length === 0 || undo.path !== jsonOf($.model.data)
            ? undefined
            : restoreLocal($.model.data, { drafts: undo.drafts, order: undo.order }, undo.action);
        if (back === undefined) {
          evictAll();
          return $.evolve(rest).run(
            DismissToast.make({ id: toastId }),
            PostBulk.make({
              ids: undo.ids,
              action: inverse,
              csrf,
              refresh: "reload",
              previous: null,
            }),
          );
        }
        remember(back);
        return $.evolve({ ...rest, data: back }).run(
          DismissToast.make({ id: toastId }),
          PostBulk.make({
            ids: undo.ids,
            action: inverse,
            csrf,
            refresh: "none",
            previous: $.model.data,
          }),
        );
      },
      FinishedPost: ($, { ok, refresh, previous }) => {
        if (!Page.is("Dashboard")($.props.page)) {
          return ok
            ? $.model
            : $.evolve({ notice: "That change did not save. Reload the page and try again." });
        }
        if (ok) return settled($, refresh);
        // Put back the list as it was, if the query is still the same one, then re-sync from the server.
        evictAll();
        const same = previous !== null && jsonOf(previous) === jsonOf($.model.data);
        return $.evolve({
          ...(same ? { data: previous } : {}),
          notice: "That change did not save. The list is reloaded.",
        }).run(backgroundLoad(same ? previous : $.model.data));
      },
      FinishedDetail: ($, { ok, previous }) =>
        ok
          ? $.model
          : $.evolve({
              detail: previous,
              notice: "That change did not save. Try again.",
            }),
      PickedRowMenu: ($, { id, value }) => {
        const draft = findDraft($.model.data, id);
        const closed = $.evolve({ rowMenu: "" });
        if (draft === undefined) return closed;
        const back = encodeURIComponent(dashPath(queryOf($.model.data)));
        const hrefs: Readonly<Record<string, string>> = {
          open: openHref(draft),
          details: draftPath(id),
          share: `${draftPath(id)}/share?return=${back}`,
        };
        const href = hrefs[value];
        if (href !== undefined) return closed.run(Go.make({ href }));
        if (value === "copy") {
          return closed.run(CopyText.make({ text: absoluteLink($.props.chrome, draft) }));
        }
        if (value === "trash" || value === "restore") {
          return fileState($, id, value, { rowMenu: "" });
        }
        if (value === "archive" || value === "unarchive") {
          return moveToArchive($, [id], value, { rowMenu: "" });
        }
        if (value === "disable" || value === "enable") {
          const data = setDisabledLocal($.model.data, id, value === "disable");
          remember(data);
          return closed.evolve({ data }).run(
            PostAction.make({
              path: draftAction(id, value),
              csrf: $.props.chrome.csrf,
              refresh: "none",
              previous: $.model.data,
            }),
          );
        }
        return closed;
      },
      CopiedLink: ($, { ok }) =>
        $.run(ok ? copyToast("Link copied", "success") : copyToast("Could not copy the link")),

      // Keyboard
      MovedCursor: ($, { delta }) => {
        const order = rowOrder($.model.data, $.props.chrome.now);
        if (order.length === 0) return $.model;
        const index = order.findIndex((draft) => draft.draftId === $.model.cursor);
        const next = Math.min(
          order.length - 1,
          Math.max(0, index < 0 ? (delta > 0 ? 0 : order.length - 1) : index + delta),
        );
        const id = order[next]?.draftId ?? "";
        return $.evolve({ cursor: id }).run(RevealElement.make({ selector: rowSelector(id) }));
      },
      PressedEnter: ($) => {
        const draft = cursorDraft($.model);
        if (draft === undefined) return $.model;
        const href = $.model.data.view === "shared" ? openHref(draft) : draftPath(draft.draftId);
        return $.run(OpenCursor.make({ href }));
      },
      PressedEscape: ($) =>
        $.model.selected.length === 0 && $.model.cursor === ""
          ? $.model
          : $.evolve({ selected: [], cursor: "" }),
      PressedOpen: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined ? $.model : $.run(Go.make({ href: openHref(draft) }));
      },
      PressedSelect: ($) => {
        const id = $.model.cursor;
        if (id === "" || $.model.data.view === "shared") return $.model;
        return $.evolve({
          selected: toggled($.model.selected, id, !$.model.selected.includes(id)),
        });
      },
      PressedStar: ($) =>
        cursorDraft($.model) === undefined || $.model.data.view === "shared"
          ? $.model
          : starStep($, $.model.cursor),
      PressedArchive: ($) => {
        const draft = cursorDraft($.model);
        return draft === undefined || $.model.data.view === "shared"
          ? $.model
          : archiveOne($, draft);
      },
      FocusedSearch: ($) => $.run(FocusElement.make({ selector: "#pb-search" })),

      // Draft detail
      SetShare: ($, { open, reason }) => {
        // An outside press must not lose a one-time key the person has not copied yet.
        if (!open && reason === "outside-press" && uncopiedKey($.model)) return $.model;
        // Escape or an outside press while an inner popup is open closes only that popup.
        const inner = $.model.inviteOpen || $.model.openSelect !== "";
        if (!open && inner && (reason === "escape-key" || reason === "outside-press")) {
          return $.evolve({ inviteOpen: false, openSelect: "" });
        }
        return $.evolve({ shareOpen: open, moreMenu: false, openSelect: "", inviteOpen: false });
      },
      SetMoreMenu: ($, { open }) => $.evolve(peer("moreMenu", open)),
      PickedMore: ($, { value }) => {
        const detail = $.model.detail;
        const closed = $.evolve({ moreMenu: false, openSelect: "" });
        if (detail === null) return closed;
        if (value === "raw") return closed.run(Go.make({ href: detail.rawUrl }));
        if (detail.role !== "owner") return closed;
        if (value === "archive" || value === "unarchive") return archiveDetail($, value);
        if (value === "disable" || value === "enable") {
          return detailStep($, { disabled: value === "disable" }, value);
        }
        return closed;
      },
      SetDelete: ($, { open }) =>
        $.evolve({ deleteOpen: open, deleteText: "", moreMenu: false, openSelect: "" }),
      EditedDelete: ($, { value }) => $.evolve({ deleteText: value }),
      ConfirmedDelete: ($) => {
        const detail = $.model.detail;
        if (detail === null || detail.role !== "owner") return $.model;
        if ($.model.deleteText.trim().toLowerCase() !== "delete") return $.model;
        return $.evolve({ busy: true }).run(
          DeleteDraft.make({ id: detail.draftId, csrf: $.props.chrome.csrf }),
        );
      },
      SetAudit: ($, { version }) => $.evolve({ auditVersion: version }),
      Copy: ($, { key, text, note }) =>
        $.run(CopyKey.make(note === undefined ? { key, text } : { key, text, note })),
      Copied: ($, { key, ok, note }) => {
        if (key === BANNER_KEY && $.model.banner !== null) {
          if (!ok) {
            // The clipboard refused: select the link so the person can copy it by hand.
            return $.run(
              SelectText.make({ selector: BANNER_SELECTOR }),
              copyToast("Could not copy. The link is selected: copy it by hand."),
            );
          }
          return $.evolve({ banner: { ...$.model.banner, copied: true } }).run(
            SetBeforeUnload.make({ active: false }),
          );
        }
        if (!ok) return $.run(copyToast("Could not copy the link"));
        const seq = $.model.copySeq + 1;
        const trimmed = (note ?? "").trim();
        return $.evolve({ copied: key, copySeq: seq }).run(
          ResetCopy.make({ seq }),
          ...(trimmed === "" ? [] : [copyToast(`Link copied · ${trimmed}`, "success")]),
        );
      },
      ResetCopied: ($, { seq }) => (seq === $.model.copySeq ? $.evolve({ copied: "" }) : $.model),
      DetectedShare: ($, { available }) =>
        available === $.model.canShare ? $.model : $.evolve({ canShare: available }),
      Shared: ($, { title, url }) => (url === "" ? $.model : $.run(ShareLink.make({ title, url }))),
      FinishedShare: ($, { outcome }) =>
        outcome === "failed"
          ? $.run(Notify.make({ id: "shared", title: "Could not share the link", type: "error" }))
          : $.model,
      EditedTag: ($, { value }) => $.evolve({ tagInput: value }),
      AddedTag: ($) => {
        const detail = $.model.detail;
        const viewer = $.model.viewer;
        const tag = $.model.tagInput.trim().toLowerCase();
        if (viewer !== null && viewer.canEdit && tag !== "") {
          if (viewer.tags.includes(tag)) return $.evolve({ tagInput: "", notice: "" });
          if (!TAG_RE.test(tag)) {
            return $.evolve({
              notice:
                "Tags must be 1 to 32 lowercase letters, digits, dots, underscores, or hyphens.",
            });
          }
          if (viewer.tags.length >= MAX_TAGS_PER_DRAFT) {
            return $.evolve({ notice: `A file can hold at most ${MAX_TAGS_PER_DRAFT} tags.` });
          }
          return viewerTagStep(
            $,
            viewer,
            [...viewer.tags, tag],
            { add_tag: tag },
            { tagInput: "" },
          );
        }
        if (detail === null || tag === "") return $.model;
        if (detail.tags.includes(tag)) return $.evolve({ tagInput: "", notice: "" });
        if (!TAG_RE.test(tag)) {
          return $.evolve({
            notice:
              "Tags must be 1 to 32 lowercase letters, digits, dots, underscores, or hyphens.",
          });
        }
        if (detail.tags.length >= MAX_TAGS_PER_DRAFT) {
          return $.evolve({
            notice: `A draft can hold at most ${MAX_TAGS_PER_DRAFT} tags.`,
          });
        }
        return detailStep(
          $,
          { tags: [...detail.tags, tag] },
          "tags",
          { add_tag: tag },
          {
            tagInput: "",
          },
        );
      },
      RemovedTag: ($, { tag }) => {
        const detail = $.model.detail;
        const viewer = $.model.viewer;
        if (viewer !== null && viewer.canEdit) {
          return viewerTagStep(
            $,
            viewer,
            viewer.tags.filter((item) => item !== tag),
            { remove_tag: tag },
          );
        }
        if (detail === null) return $.model;
        return detailStep($, { tags: detail.tags.filter((item) => item !== tag) }, "tags", {
          remove_tag: tag,
        });
      },

      // Share panel
      SetInvite: ($, { open }) =>
        $.evolve(open ? { inviteOpen: true, openSelect: "" } : { inviteOpen: false }),
      EditedInvite: ($, { value }) => $.evolve({ inviteInput: value, invitePick: null }),
      PickedInvite: ($, { value }) => {
        const pick = $.model.sharing?.picks.find(
          (item) => pickValue(item.type, item.value) === value,
        );
        return $.evolve({
          invitePick: value,
          inviteInput: pick === undefined ? $.model.inviteInput : pick.name,
          inviteOpen: false,
        });
      },
      ChoseInviteRole: ($, { role }) =>
        $.evolve({ inviteRole: role === "editor" ? "editor" : "viewer", openSelect: "" }),
      Invited: ($) => {
        const pick =
          $.model.invitePick === null
            ? undefined
            : $.model.sharing?.picks.find(
                (item) => pickValue(item.type, item.value) === $.model.invitePick,
              );
        const text = $.model.inviteInput.trim();
        if (pick === undefined && text === "") return $.model;
        const body =
          pick === undefined
            ? { type: "auto", value: text, role: $.model.inviteRole }
            : { type: pick.type, value: pick.value, role: $.model.inviteRole };
        return shareStep($, "sharing/grants", body, {
          inviteInput: "",
          invitePick: null,
          inviteOpen: false,
        });
      },
      SetSelect: ($, { key, open }) =>
        open
          ? $.evolve({ openSelect: key, inviteOpen: false })
          : $.evolve({ openSelect: $.model.openSelect === key ? "" : $.model.openSelect }),
      ChoseGrantRole: ($, { type, value, role }) =>
        shareStep($, "sharing/grants", { type, value, role }),
      Revoked: ($, { type, value }) => shareStep($, "sharing/revoke", { type, value }),
      ChoseAccess: ($, { value }) => shareStep($, "sharing", { visibility: value }),
      ChoseWorkspace: ($, { value }) => shareStep($, "sharing", { workspace: value }),
      LoadedSharing: ($, { sharing }) =>
        $.evolve({
          sharing,
          busy: false,
          notice: "",
          ...($.model.detail === null ? {} : { detail: { ...$.model.detail, sharing } }),
        }),

      // Internet links
      ChoseShareTab: ($, { value }) =>
        $.evolve({ shareTab: value === "internet" ? "internet" : "tailnet", openSelect: "" }),
      // On a short screen the composer opens below the fold: bring it into view.
      OpenedComposer: ($, { mode }) => {
        const block =
          $.model.sharing?.publicSharing ?? $.model.detail?.sharing.publicSharing ?? null;
        return $.evolve({
          ...COMPOSER_RESET,
          composer: mode,
          publicHost: composerHost(block, mode),
          revokeConfirm: "",
        }).run(RevealElement.make({ selector: ".pb-public-composer" }));
      },
      ClosedComposer: ($) => $.evolve(COMPOSER_RESET),
      ChosePublicHost: ($, { host }) => $.evolve({ publicHost: host === "share" ? "share" : "s" }),
      ChosePublicTtl: ($, { ttl }) => $.evolve({ publicTtl: ttl }),
      EditedPassphrase: ($, { value }) => $.evolve({ passphrase: value }),
      ToggledPassphrase: ($) => $.evolve({ showPassphrase: !$.model.showPassphrase }),
      EditedSlug: ($, { value }) => $.evolve({ publicSlug: value }),
      ToggledReplace: ($, { checked }) => $.evolve({ publicReplace: checked }),
      ToggledPublicAck: ($, { checked }) =>
        $.evolve({ publicAck: checked, ...(checked ? { publicError: "" } : {}) }),
      ToggledTopoAck: ($, { checked }) => $.evolve({ topoAck: checked }),
      SubmittedPublic: ($) => createStep($),
      StartedPublicJob: ($, { jobId, kind, shareId }) => {
        const id = sharingDraft($.model);
        return id === ""
          ? $.model
          : $.run(PollPublicJob.make({ draftId: id, jobId, kind, shareId }));
      },
      FinishedPublicJob: ($, { kind, ok, shareId, share, oneTimeUrl, error }) => {
        const id = sharingDraft($.model);
        const reload = LoadPublicShares.make({ draftId: id });
        if (kind === "revoke") {
          const revoking = $.model.revoking.filter((item) => item !== shareId);
          if (!ok) return $.evolve({ revoking, publicError: error }).run(reload);
          const dropBanner = $.model.banner?.shareId === shareId;
          return $.evolve({ revoking, ...(dropBanner ? { banner: null } : {}) }).run(
            reload,
            ...(dropBanner ? [SetBeforeUnload.make({ active: false })] : []),
          );
        }
        if (!ok || share === null) {
          return $.evolve({ publicBusy: false, publicError: error });
        }
        const url = share.mode === "e2ee" ? oneTimeUrl : share.url;
        const banner = {
          mode: share.mode,
          url,
          shareId: share.shareId,
          copied: false,
          passphrase: share.hasPassphrase,
        };
        // The banner leads the panel; on a short screen the create button left it scrolled away.
        return $.evolve({ ...COMPOSER_RESET, publicBusy: false, banner }).run(
          reload,
          RevealElement.make({ selector: ".pb-public-banner" }),
          ...(share.mode === "e2ee" && url !== "" ? [SetBeforeUnload.make({ active: true })] : []),
        );
      },
      BlockedPublic: ($, { findings }) =>
        $.evolve({
          publicBusy: false,
          findings,
          findingsMode: $.model.composer,
          topoAck: false,
          publicError: "",
        }),
      FailedPublic: ($, { message, shareId }) =>
        $.evolve({
          publicError: message,
          ...(shareId === ""
            ? { publicBusy: false }
            : { revoking: $.model.revoking.filter((item) => item !== shareId) }),
        }),
      SelectedBannerUrl: ($) => $.run(SelectText.make({ selector: BANNER_SELECTOR })),
      DismissedBanner: ($) =>
        $.evolve({ banner: null }).run(SetBeforeUnload.make({ active: false })),
      AskedRevoke: ($, { shareId }) => $.evolve({ revokeConfirm: shareId }),
      CancelledRevoke: ($) => $.evolve({ revokeConfirm: "" }),
      ConfirmedRevoke: ($, { shareId }) => {
        const id = sharingDraft($.model);
        if (id === "" || $.model.revoking.includes(shareId)) return $.model;
        return $.evolve({
          revokeConfirm: "",
          revoking: [...$.model.revoking, shareId],
          publicError: "",
        }).run(RevokePublicShare.make({ draftId: id, shareId, csrf: $.props.chrome.csrf }));
      },
      LoadedPublic: ($, { publicSharing }) => $.evolve(withPublic($.model, publicSharing)),

      // Connect
      ChoseConnectTab: ($, { value }) => $.evolve({ connectTab: value }),

      // Dashboard: layout
      ChoseLayout: ($, { layout }) =>
        layout === $.model.layout
          ? $.model
          : // The layout is a view of the rows already here: it flips now, and nothing refetches.
            $.evolve({ layout, display: false }).run(
              RememberLayout.make({ layout }),
              SavePrefs.make({ layout, csrf: $.props.chrome.csrf }),
            ),

      // Upload
      SetUpload: ($, { open }) =>
        $.evolve({
          uploadOpen: open,
          ...(open
            ? {}
            : {
                uploads: $.model.uploads.filter((entry) =>
                  UploadStatus.guards.Uploading(entry.status),
                ),
              }),
        }),
      PickedFiles: ($, { files }) => {
        if (files.length === 0) return $.model;
        const picks = files.map((file, index) => ({
          file,
          entry: {
            id: `up:${$.model.uploadSeq + index + 1}`,
            name: file.name,
            size: file.size,
            status: UploadStatus.cases.Uploading.make({}),
          },
        }));
        return $.evolve({
          uploads: [...$.model.uploads, ...picks.map((pick) => pick.entry)],
          uploadSeq: $.model.uploadSeq + files.length,
        }).run(
          ...picks.map((pick) =>
            UploadFile.make({ id: pick.entry.id, file: pick.file, csrf: $.props.chrome.csrf }),
          ),
        );
      },
      RejectedFiles: ($, { message }) => $.evolve({ notice: message }),
      UploadedFile: ($, { id, ok, message }) => {
        const status = ok
          ? UploadStatus.cases.Done.make({ ref: message })
          : UploadStatus.cases.Failed.make({ reason: message });
        const uploads = $.model.uploads.map((entry) =>
          entry.id === id ? { ...entry, status } : entry,
        );
        const finished = !uploads.some((entry) => UploadStatus.guards.Uploading(entry.status));
        const next = $.evolve({ uploads });
        // Every file answered: show the new rows, and let the pipeline indicator start.
        if (
          !finished ||
          !Page.is("Dashboard")($.props.page) ||
          !uploads.some((entry) => UploadStatus.guards.Done(entry.status))
        ) {
          return next;
        }
        evictAll();
        return next.run(backgroundLoad($.model.data));
      },
      ClearedUploads: ($) => $.evolve({ uploads: [] }),
      RefreshTick: ($) =>
        $.model.loading || !Page.is("Dashboard")($.props.page)
          ? $.model
          : $.run(backgroundLoad($.model.data)),

      // Trash
      TrashedDraft: ($, { id }) => fileState($, id, "trash"),
      RestoredDraft: ($, { id }) => fileState($, id, "restore"),
      AskedPurge: ($, { id }) => $.evolve({ purgeConfirm: id }),
      CancelledPurge: ($) => $.evolve({ purgeConfirm: "" }),
      ConfirmedPurge: ($, { id }) => {
        // The immutable id, never the slug: a trashed file's slug may name a live draft by now.
        const data = removeLocal($.model.data, [id], "purge");
        remember(data);
        return $.evolve({ purgeConfirm: "", data }).run(
          ApplyFileAction.make({
            ref: id,
            action: "purge",
            csrf: $.props.chrome.csrf,
            refresh: "fill",
            previous: $.model.data,
          }),
        );
      },

      // Viewer
      ChoseViewerTab: ($, { tab }) => $.evolve({ viewerTab: tab }),
      SiteLoaded: ($) => $.evolve({ siteState: "ready" }),
      SiteFailed: ($) =>
        $.model.siteState === "ready" ? $.model : $.evolve({ siteState: "failed" }),
      RetriedSite: ($) => $.evolve({ siteState: "loading" }),
      ChoseSpeed: ($, { speed }) => $.evolve({ speed }),
      SetZoom: ($, { zoom }) => $.evolve({ zoom }),
      ChoseFilesPage: ($, { page }) => {
        const viewer = $.model.viewer;
        // A page is on its way: a second click would move past rows that have not arrived, and
        // leave the pager on an empty page. The click is ignored until the rows land.
        if (viewer === null || $.model.filesLoading) return $.model;
        const last = Math.max(0, Math.ceil(viewer.filesTotal / MANIFEST_PAGE) - 1);
        const at = Math.min(last, Math.max(0, page));
        const need = Math.min(viewer.filesTotal, (at + 1) * MANIFEST_PAGE);
        if (viewer.files.length >= need) {
          return $.evolve({ filesPage: at });
        }
        return $.evolve({ filesPage: at, filesLoading: true, filesFailedAt: -1 }).run(
          LoadManifest.make({
            ref: viewer.ref,
            offset: viewer.files.length,
            csrf: $.props.chrome.csrf,
          }),
        );
      },
      LoadedFiles: ($, { offset, files, total }) => {
        const viewer = $.model.viewer;
        if (viewer === null) return $.model;
        // The list from the start replaces what is shown: the archive was indexed again.
        if (offset === 0) {
          return $.evolve({
            filesLoading: false,
            filesFailedAt: -1,
            filesPage: 0,
            viewer: { ...viewer, files, filesTotal: total },
          });
        }
        if (offset !== viewer.files.length) return $.evolve({ filesLoading: false });
        return $.evolve({
          filesLoading: false,
          filesFailedAt: -1,
          viewer: { ...viewer, files: [...viewer.files, ...files], filesTotal: total },
        });
      },
      FailedFiles: ($, { offset }) =>
        $.evolve({
          filesLoading: false,
          filesFailedAt: offset,
          // A page that did not arrive steps the pager back to the rows that did.
          filesPage: offset === 0 ? $.model.filesPage : Math.max(0, $.model.filesPage - 1),
          notice: "Could not load the files. Try again.",
        }),
      RetriedFiles: ($) => {
        const viewer = $.model.viewer;
        if (viewer === null || $.model.filesLoading || $.model.filesFailedAt < 0) return $.model;
        return $.evolve({ filesLoading: true, filesFailedAt: -1, notice: "" }).run(
          LoadManifest.make({
            ref: viewer.ref,
            offset: $.model.filesFailedAt,
            csrf: $.props.chrome.csrf,
          }),
        );
      },
      Reindex: ($) => {
        const viewer = $.model.viewer;
        if (viewer === null || !viewer.canEdit || $.model.reindexing) return $.model;
        return $.evolve({
          reindexing: true,
          notice: "",
          viewer: { ...viewer, pipelineStatus: "queued", pipelineDone: 0 },
        }).run(
          ApplyFileAction.make({
            ref: viewer.ref,
            action: "reindex",
            csrf: $.props.chrome.csrf,
            refresh: "none",
            previous: null,
          }),
        );
      },
      Reindexed: ($, { ok }) =>
        $.evolve({
          reindexing: false,
          ...(ok ? {} : { notice: "Could not start the pipeline again. Try again." }),
        }),
      LoadedPipeline: ($, { status, done, total, autoSummary, transcript, posterUrl, shotUrl }) => {
        const viewer = $.model.viewer;
        if (viewer === null) return $.model;
        const next = {
          ...viewer,
          pipelineStatus: status,
          pipelineDone: done,
          pipelineTotal: total,
          autoSummary,
          transcript,
          posterUrl: posterUrl === "" ? viewer.posterUrl : posterUrl,
          shotUrl: shotUrl === "" ? viewer.shotUrl : shotUrl,
        };
        // A ZIP opened while it was queued has no entry list: its probe has only just run. Read the
        // list again from the start now that the pipeline is done.
        // The entries that are shown stay until the new ones arrive, so a failed read loses nothing.
        const finishedZip =
          status === "done" &&
          viewer.pipelineStatus !== "done" &&
          viewer.archive &&
          !$.model.filesLoading;
        if (!finishedZip) return $.evolve({ viewer: next });
        return $.evolve({ viewer: next, filesLoading: true, filesFailedAt: -1 }).run(
          LoadManifest.make({ ref: viewer.ref, offset: 0, csrf: $.props.chrome.csrf }),
        );
      },
      LostPipeline: ($) => {
        const viewer = $.model.viewer;
        if (viewer === null) return $.model;
        return $.evolve({
          viewer: { ...viewer, pipelineStatus: "none", pipelineDone: 0, pipelineTotal: 0 },
          notice: "Could not follow the processing. Reload to see the result.",
        });
      },
      FinishedViewer: ($, { ok, previous }) =>
        ok
          ? $.model
          : $.evolve({ viewer: previous, notice: "That change did not save. Try again." }),
    },
    view: (h, model) => {
      const chrome = h.props.chrome;
      const page = h.props.page;
      const body = Page.match(page, {
        Viewer: () => viewerPage(h, chrome, model),
        Dashboard: () => dashboardPage(h, chrome, model),
        Keys: ({ keys }) => keysPage(h, chrome, keys),
        Activate: ({ activate }) => activatePage(h, chrome, activate),
        Detail: ({ detail }) => detailPage(h, chrome, model, detail),
        Share: ({ share }) => sharePage(h, chrome, model, share),
        Connect: ({ connect }) => connectPage(h, chrome, model, connect),
      });
      const drafts = { label: "Drafts", href: `${pathPrefix(chrome.baseUrl)}/dashboard` };
      const crumb = Page.match(page, {
        Viewer: ({ viewer }) => [drafts, { label: (model.viewer ?? viewer).title }],
        Dashboard: () => "Drafts",
        Keys: () => "API keys",
        Activate: () => "Activate CLI",
        Detail: ({ detail }) => [drafts, { label: (model.detail ?? detail).title }],
        Share: ({ share }) => [
          drafts,
          {
            label: share.title,
            href: draftPath(share.sharing.draftId, pathPrefix(chrome.baseUrl)),
          },
          { label: "Share" },
        ],
        Connect: () => "Connect",
      });
      // Keep `.pb-toasts` out of the top layer at rest so an always-open `:popover-open` never
      // freezes Mobile Safari 26/27 live theme-color / Liquid Glass chrome re-sampling, and
      // promote it into `#top-layer` whenever a modal dialog or drawer is open so toasts stay
      // above the backdrop, interactive, and announced by screen readers.
      const modalOpen =
        model.shareOpen ||
        model.deleteOpen ||
        model.palette ||
        model.auditVersion !== 0 ||
        model.uploadOpen;
      return PbToastHost(h, {
        topLayer: modalOpen,
        action: {
          type: "undo",
          label: "Undo",
          onPress: (toast) => Msg.Undid({ toastId: toast.id }),
        },
        children: [shell(h, chrome, model, crumb, body), palette(h, chrome, model)],
      });
    },
    subscriptions: ({ model, props }) => {
      // Shortcuts stay off while the palette, a popover or a row menu has the keyboard.
      const dashboard =
        Page.is("Dashboard")(props.page) &&
        !model.palette &&
        !model.account &&
        !model.filter &&
        !model.display &&
        !model.uploadOpen &&
        model.rowMenu === "";
      const lastUndo = model.undos.at(-1);
      // The first open anchored overlay, in this order, names the scroll watch.
      const scrollKey = [
        ["account", model.account],
        ["filter", model.filter],
        ["display", model.display],
        [`row:${model.rowMenu}`, model.rowMenu !== ""],
        ["more", model.moreMenu],
      ].find(([, open]) => open)?.[0];
      const viewer = model.viewer;
      return [
        ...(typeof scrollKey === "string" ? [pageScroll(scrollKey)] : []),
        // Back and Forward step through the queries the tabs and pages pushed.
        ...(Page.is("Dashboard")(props.page)
          ? [
              Subscription.make(
                "popstate",
                Stream.unwrap(
                  Effect.map(Browser, (browser) =>
                    (browser.popped ?? Stream.empty).pipe(
                      Stream.map((path): Msg => Msg.Popped({ path })),
                    ),
                  ),
                ),
              ),
            ]
          : []),
        // While the pipeline works, fetch the rows (or the open file) every few seconds.
        ...(Page.is("Dashboard")(props.page) && model.data.processing > 0
          ? [
              Subscription.make(
                "pipeline-refresh",
                Stream.tick("3 seconds").pipe(Stream.map(() => Msg.RefreshTick())),
              ),
            ]
          : []),
        ...(viewer !== null && isProcessing(viewer.pipelineStatus)
          ? [
              Subscription.make(
                `pipeline-poll:${viewer.ref}`,
                Stream.tick("2 seconds").pipe(
                  Stream.mapEffect(() =>
                    Effect.flatMap(Browser, (browser) =>
                      browser.api(
                        "GET",
                        `/api/drafts/${encodeURIComponent(viewer.ref)}/pipeline`,
                        props.chrome.csrf,
                      ),
                    ).pipe(
                      Effect.map((reply) =>
                        reply.ok
                          ? pipelineMessage(reply.data)
                          : reply.status === 403 || reply.status === 404
                            ? Msg.LostPipeline()
                            : Msg.Ignored(),
                      ),
                    ),
                  ),
                ),
              ),
            ]
          : []),
        // A live site that sends no `load` in time (or an `error`) gives way to its screenshot.
        ...(viewer !== null &&
        viewer.kind === "site" &&
        viewer.siteUrl !== "" &&
        model.siteState === "loading"
          ? [
              Subscription.make(
                `site-timeout:${viewer.ref}`,
                fromEffect(Effect.sleep(SITE_LOAD_TIMEOUT).pipe(Effect.as(Msg.SiteFailed()))),
              ),
              // A framed page fires `load` for a refused connection too, so ask the site itself.
              Subscription.make(
                `site-probe:${viewer.ref}`,
                fromEffect(
                  Effect.flatMap(Browser, (browser) => browser.probe(viewer.siteUrl)).pipe(
                    Effect.map((up) => (up ? Msg.SiteLoaded() : Msg.SiteFailed())),
                  ),
                ),
              ),
            ]
          : []),
        HtmlSubscription.keySequences([
          // Off only while the delete confirm is open: it needs a deliberate answer. Over any
          // other overlay the shortcut still toggles the palette.
          ...(model.deleteOpen
            ? []
            : [
                {
                  key: "k",
                  mod: true,
                  message: model.palette ? Msg.ClosedPalette() : Msg.OpenedPalette(),
                  whileTyping: true,
                  whileModal: true,
                },
              ]),
          ...(dashboard
            ? [
                { key: "j", message: Msg.MovedCursor({ delta: 1 }) },
                { key: "k", message: Msg.MovedCursor({ delta: -1 }) },
                { key: "o", message: Msg.PressedOpen() },
                { key: "x", message: Msg.PressedSelect() },
                { key: "f", message: Msg.PressedStar() },
                { key: "s", message: Msg.PressedStar() },
                { key: "e", message: Msg.PressedArchive() },
                { key: "/", message: Msg.FocusedSearch() },
                ...(model.cursor === "" ? [] : [{ key: "Enter", message: Msg.PressedEnter() }]),
                ...(model.selected.length === 0 && model.cursor === ""
                  ? []
                  : [{ key: "Escape", message: Msg.PressedEscape() }]),
                ...(lastUndo === undefined
                  ? []
                  : [{ key: "z", message: Msg.Undid({ toastId: lastUndo.toastId }) }]),
              ]
            : []),
        ]),
        ...(Page.is("Detail")(props.page) || Page.is("Share")(props.page)
          ? [
              Subscription.make(
                "native-share",
                fromEffect(
                  Effect.flatMap(Browser, (browser) => browser.canShare).pipe(
                    Effect.map((available) => Msg.DetectedShare({ available })),
                  ),
                ),
              ),
            ]
          : []),
      ];
    },
  })
  .pipe(Component.provide(ManagementCommands.pipe(Layer.provideMerge(Toaster.layer))));
