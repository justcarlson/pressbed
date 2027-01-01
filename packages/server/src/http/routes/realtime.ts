/**
 * The realtime routes: `GET /api/events` (a server-sent stream), `GET /api/events/poll` (its
 * long-poll twin), `GET /api/capabilities`, `GET /api/machines` and `POST /api/machines/heartbeat`.
 *
 * Both event routes judge every event against the viewer's live role, so a viewer never reads an
 * artifact, a `_chats/*` document or another person's `users/*` document that the same viewer could
 * not read over the artifact routes. A frame lease passed as `?lease=` is renewed on every ping and
 * every poll after the same live check, so the shell page keeps its frame without a reload.
 */
import type { CartridgeSpec } from "@pressbed/capability";
import {
  HOST_RE,
  MAX_HEARTBEAT_BYTES,
  canReadDoc,
  listMachines,
  openStream,
  recordHeartbeat,
} from "@pressbed/realtime";
import type { RealtimeEvent } from "@pressbed/realtime";
import { Clock, Effect, Option, Schema } from "effect";
import { eventsCartridge, roleIn, snapshotOf as snapshotOfDraft } from "../../cartridges.ts";
import type { DraftSnapshot, HostEnv } from "../../cartridges.ts";
import { ROLE_RANK } from "../../store/rbac.ts";
import type { Identity } from "../../store/rbac.ts";
import { StorageError } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { readLargeBody } from "../body.ts";
import type { Ctx, Early, Reply, Who } from "../context.ts";
import {
  artifactLive,
  artifactRowOf,
  heldFrame,
  passiveKeyOf,
  renewLiveFrame,
} from "../frame-lease.ts";
import { json, jsonError, rateLimited, unauthorized } from "../reply.ts";
import {
  apiIdentity,
  asIdentity,
  hasBearer,
  nowSeconds,
  passiveBridgeIdentity,
  session,
  str,
  withRoles,
} from "../session.ts";
import { hostEnv } from "./artifacts.ts";

/** The longest a poll waits for news, in seconds. */
const MAX_POLL_SECONDS = 30;
const DEFAULT_POLL_SECONDS = 25;
const POLL_PAGE = 500;
const CURSOR_RE = /^[0-9]{1,15}$/;
const HEARTBEAT_PER_MINUTE = 60;

const EVENT_STREAM_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Content-Type", "text/event-stream; charset=utf-8"],
  ["Cache-Control", "no-store"],
  ["X-Accel-Buffering", "no"],
];

const Heartbeat = Schema.fromJsonString(Schema.Struct({ host: Schema.String }));
const decodeHeartbeat = Schema.decodeUnknownOption(Heartbeat);

/** What a `delete` event carries to judge access after the artifact is gone. */
const Was = Schema.Struct({
  draft: Schema.Record(Schema.String, Schema.Unknown),
  grants: Schema.Array(
    Schema.Struct({ type: Schema.String, value: Schema.String, role: Schema.String }),
  ),
});
const decodeWas = Schema.decodeUnknownOption(Was);

/** A `doc` event's data as far as the access check reads it: the body's `owner`, when it has one. */
const DocData = Schema.Struct({
  data: Schema.Struct({ owner: Schema.String }),
});
const decodeDocData = Schema.decodeUnknownOption(DocData);

const docOwnerOf = (data: unknown): string | undefined =>
  Option.getOrUndefined(Option.map(decodeDocData(data), (doc) => doc.data.owner));

/** The reader of one request. */
interface Actor {
  /** The identity the roles are judged on: a passive reader's `accountId` is its lease key. */
  readonly identity: Identity;
  /** The identity a frame lease is matched against. */
  readonly leaseWho: Who;
  /** The key of the per-reader stream cap. */
  readonly principal: string;
  /** The account that `users/<name>` documents belong to: empty for a passive reader. */
  readonly docAccount: string;
  readonly login: string;
  readonly passive: boolean;
}

const rank = (role: string | null): number => (role === null ? 0 : (ROLE_RANK[role] ?? 0));

const actorFrom = (who: Who, leaseWho: Who, passive: boolean): Actor | undefined => {
  const identity = asIdentity(who);
  const account = identity?.accountId;
  if (identity === null || typeof account !== "string" || account === "") {
    return undefined;
  }
  return {
    identity,
    leaseWho,
    principal: account,
    docAccount: passive ? "" : account,
    login: str(who["login"]) ?? str(who["email"]) ?? str(who["accountName"]) ?? account,
    passive,
  };
};

/**
 * Who is asking. A Bearer key wins. A write needs a key or a session with its CSRF token; a read
 * takes the session cookie, since `EventSource` cannot send headers. Only a same-origin read through
 * the proxy listener may be a passive Tailscale reader, and only when `passive` is allowed.
 */
const actorOf = (ctx: Ctx, passive: boolean): Effect.Effect<Actor | undefined, StoreError> =>
  Effect.gen(function* () {
    const read = ctx.method === "GET" || ctx.method === "HEAD";
    if (hasBearer(ctx) || !read) {
      const keyed = yield* withRoles(ctx, yield* apiIdentity(ctx));
      return keyed === undefined ? undefined : actorFrom(keyed, keyed, false);
    }
    const signedIn = yield* session(ctx);
    if (signedIn !== undefined) {
      return actorFrom(signedIn, signedIn, false);
    }
    const bridged = passive ? passiveBridgeIdentity(ctx) : undefined;
    const key = bridged === undefined ? undefined : passiveKeyOf(bridged);
    return bridged === undefined || key === undefined
      ? undefined
      : actorFrom({ ...bridged, accountId: key }, bridged, true);
  });

const refused = (ctx: Ctx): Reply =>
  ctx.header("Sec-Fetch-Site") === "cross-site"
    ? jsonError(403, "Cross-site request.")
    : unauthorized();

/** The first valid cursor: `Last-Event-ID`, then `?since`. `undefined` means no backlog. */
const cursorOf = (ctx: Ctx, params: URLSearchParams): number | undefined => {
  const candidates = [ctx.header("Last-Event-ID")?.trim(), params.get("since")?.trim()];
  const found = candidates.find((value) => value !== undefined && CURSOR_RE.test(value));
  return found === undefined ? undefined : Number(found);
};

/** The viewer's authority over each event, from the live role at the time of delivery. */
const authorizer =
  (ctx: Ctx, current: () => Actor) =>
  (event: RealtimeEvent, memo: Map<string, unknown>): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const env = hostEnv(ctx);
      const initial = current();
      const actor = ctx.shared.config.auth.policy.personal
        ? yield* actorOf(ctx, initial.passive)
        : initial;
      if (!actor || actor.principal !== initial.principal) return false;
      let snapshot: DraftSnapshot | undefined;
      if (event.type === "delete") {
        const was = decodeWas(event.was);
        snapshot = Option.isSome(was)
          ? { draft: was.value.draft, grants: was.value.grants }
          : undefined;
      } else {
        const key = `snapshot:${event.a}`;
        if (!memo.has(key)) {
          memo.set(key, yield* snapshotOf(env, event.a));
        }
        snapshot = memo.get(key) as DraftSnapshot | undefined;
      }
      if (snapshot === undefined) {
        return false;
      }
      const role = roleIn(env, actor.identity, snapshot);
      if (rank(role) < 1) {
        return false;
      }
      return event.type !== "doc" || event.path === undefined
        ? true
        : canReadDoc(
            event.path,
            { principal: actor.docAccount, owner: role === "owner" },
            docOwnerOf(event.data),
          );
    }).pipe(Effect.catch(() => Effect.succeed(false)));

/** `snapshotOf` with its failure in the Store vocabulary, so a hiccup reads as a storage fault. */
const snapshotOf = (env: HostEnv, draftId: string) =>
  Effect.mapError(
    snapshotOfDraft(env, draftId),
    () => new StorageError({ message: "Storage unavailable." }),
  );

/** The artifact a stream follows, as a draft id; `undefined` when `?a=` is absent. */
const targetOf = (
  ctx: Ctx,
  params: URLSearchParams,
): Effect.Effect<{ readonly draftId: string } | "none" | undefined, StoreError> =>
  Effect.gen(function* () {
    const ref = params.get("a");
    if (ref === null || ref === "") {
      return "none";
    }
    const found = yield* ctx.shared.store.resolveDraft(ref.toLowerCase());
    return found === undefined ? undefined : { draftId: String(found["draftId"]) };
  });

/**
 * Whether the reader still holds their place: the session or passive header stands, the artifact is
 * live, the live role is at least a viewer, and a lease (when given) renews.
 */
const standing = (
  ctx: Ctx,
  actor: Actor,
  draftId: string | undefined,
  lease: string | undefined,
  known?: DraftSnapshot | undefined,
): Effect.Effect<boolean, StoreError> =>
  Effect.gen(function* () {
    if (draftId === undefined) {
      return true;
    }
    const env = hostEnv(ctx);
    const snapshot = known === undefined ? yield* snapshotOf(env, draftId) : known;
    if (snapshot === undefined || rank(roleIn(env, actor.identity, snapshot)) < 1) {
      return false;
    }
    if (lease === undefined) {
      return true;
    }
    const now = nowSeconds();
    const row = yield* artifactRowOf(ctx, draftId);
    if (row === undefined || !artifactLive(row, now)) {
      return false;
    }
    return (
      (yield* renewLiveFrame(ctx, lease, snapshot.draft, actor.leaseWho, row, now)) !== undefined
    );
  });

interface RequestContext {
  readonly actor: Actor;
  readonly params: URLSearchParams;
  readonly draftId: string | undefined;
  readonly lease: string | undefined;
  readonly since: number | undefined;
}

type ResolvedRequest =
  | { readonly ok: true; readonly request: RequestContext }
  | { readonly ok: false; readonly reply: Reply };

/** The shared prelude of the event stream and its long-poll twin. */
const resolveRequest = (ctx: Ctx): Effect.Effect<ResolvedRequest, StoreError> =>
  Effect.gen(function* () {
    const actor = yield* actorOf(ctx, true);
    if (actor === undefined) {
      return { ok: false, reply: refused(ctx) };
    }
    const params = new URLSearchParams(ctx.query);
    const target = yield* targetOf(ctx, params);
    if (target === undefined) {
      return { ok: false, reply: jsonError(404, "Not found.") };
    }
    const draftId = target === "none" ? undefined : target.draftId;
    const lease = params.get("lease") ?? undefined;
    if (lease !== undefined && draftId === undefined) {
      return { ok: false, reply: jsonError(400, "A lease needs an artifact.") };
    }
    return {
      ok: true,
      request: { actor, params, draftId, lease, since: cursorOf(ctx, params) },
    };
  });

const busy = (): Reply =>
  jsonError(503, "Too many open event streams. Retry shortly.", [["Retry-After", "2"]]);

const events = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { hub, sse } = ctx.shared;
    if (hub === undefined || sse === undefined) {
      return jsonError(404, "Not found.");
    }
    const resolved = yield* resolveRequest(ctx);
    if (!resolved.ok) {
      return resolved.reply;
    }
    const { actor: first, params, draftId, lease, since } = resolved.request;
    if (draftId !== undefined && !(yield* standing(ctx, first, draftId, lease))) {
      return jsonError(404, "Not found.");
    }
    // Presence needs a named artifact, a same-origin page and a reader of at least viewer.
    const here =
      params.has("here") && draftId !== undefined && ctx.header("Sec-Fetch-Site") === "same-origin";
    if (ctx.isHead) {
      return { status: 200, headers: EVENT_STREAM_HEADERS };
    }
    const release = sse.acquire(first.principal);
    if (release === undefined) {
      return busy();
    }
    let actor = first;
    const stream = yield* openStream({
      hub,
      artifact: draftId,
      login: here ? first.login : undefined,
      pingEvery: first.leaseWho["grantId"] === undefined ? undefined : "2 seconds",
      since,
      authorize: authorizer(ctx, () => actor),
      recheck: Effect.gen(function* () {
        // A reader who opened as a session stays one: a signed-out session ends the stream, it does
        // not fall back to the passive header.
        const fresh = yield* actorOf(ctx, first.passive);
        if (fresh === undefined) {
          return false;
        }
        actor = fresh;
        return yield* standing(ctx, fresh, draftId, lease);
        // A storage hiccup is not a revocation: keep the stream and look again next time.
      }).pipe(Effect.catch(() => Effect.succeed(!ctx.shared.config.auth.policy.personal))),
      release,
    }).pipe(Effect.onInterrupt(() => Effect.sync(release)));
    return stream === undefined ? busy() : { status: 200, headers: EVENT_STREAM_HEADERS, stream };
  });

const pollSeconds = (raw: string | null): number => {
  const parsed = raw !== null && CURSOR_RE.test(raw.trim()) ? Number(raw.trim()) : undefined;
  return Math.min(parsed ?? DEFAULT_POLL_SECONDS, MAX_POLL_SECONDS);
};

const poll = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { hub } = ctx.shared;
    if (hub === undefined) {
      return jsonError(404, "Not found.");
    }
    const resolved = yield* resolveRequest(ctx);
    if (!resolved.ok) {
      return resolved.reply;
    }
    const { actor, params, draftId, lease, since } = resolved.request;
    const head = yield* hub.head;
    if (draftId !== undefined) {
      // One answer for "no such artifact", "not yours" and "no such lease for you": a reader learns
      // nothing about an artifact they hold no lease on and may not see.
      const present = yield* snapshotOf(hostEnv(ctx), draftId);
      const held =
        lease === undefined ||
        heldFrame(lease, draftId, actor.leaseWho, nowSeconds()) !== undefined;
      if (present === undefined || !held) {
        return jsonError(404, "Not found.");
      }
      if (!(yield* standing(ctx, actor, draftId, lease, present))) {
        if (lease === undefined) {
          return jsonError(404, "Not found.");
        }
        // The reader's own lease outlived their access: say so, so the page can stop at once.
        return json(200, { events: [], nextSeq: since ?? head, revoked: true }, [
          ["Cache-Control", "no-store"],
        ]);
      }
    }
    const renewed = lease === undefined ? {} : { leaseRenewed: true };
    if (since === undefined) {
      return json(200, { events: [], nextSeq: head, ...renewed }, [["Cache-Control", "no-store"]]);
    }
    const authorize = authorizer(ctx, () => actor);
    const started = yield* Clock.currentTimeMillis;
    const deadline = started + pollSeconds(params.get("timeout")) * 1000;
    let from = since;
    for (;;) {
      const read = yield* hub.read(from, { artifact: draftId, authorize, limit: POLL_PAGE });
      if (
        ctx.shared.config.auth.policy.personal &&
        (yield* actorOf(ctx, actor.passive))?.principal !== actor.principal
      )
        return refused(ctx);
      if (read.failed) {
        // The log could not be read: the cursor stays where it was, so the client asks again.
        return jsonError(503, "Events are unavailable. Retry shortly.", [["Retry-After", "1"]]);
      }
      if (read.events.length > 0) {
        return json(200, { events: read.events, nextSeq: read.nextSeq, ...renewed }, [
          ["Cache-Control", "no-store"],
        ]);
      }
      if (read.nextSeq > from) {
        // Rows past the cursor that this reader may not see: skip them and look again.
        from = read.nextSeq;
        continue;
      }
      const left = deadline - (yield* Clock.currentTimeMillis);
      if (left <= 0 || hub.draining()) {
        return json(200, { events: [], nextSeq: from, ...renewed }, [
          ["Cache-Control", "no-store"],
        ]);
      }
      yield* hub.wait(from, left);
    }
  });

const capabilities = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const actor = yield* actorOf(ctx, false);
    if (actor === undefined) {
      return unauthorized();
    }
    const live = ctx.shared.hub !== undefined;
    return json(
      200,
      {
        sse: live,
        poll: live,
        presence: live,
        machines: true,
        artifacts: ctx.shared.config.siteBaseUrl === undefined ? "static" : "interactive",
      },
      [["Cache-Control", "no-store"]],
    );
  });

const machines = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const actor = yield* actorOf(ctx, false);
    if (actor === undefined) {
      return unauthorized();
    }
    const now = yield* Clock.currentTimeMillis;
    const list = yield* listMachines(ctx.shared.store.db, actor.principal, now);
    return json(200, list, [["Cache-Control", "no-store"]]);
  });

const heartbeat = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const actor = yield* actorOf(ctx, false);
    if (actor === undefined) {
      return unauthorized();
    }
    const wait = yield* ctx.shared.rateLimiter.allow(
      `machine:${actor.principal}`,
      HEARTBEAT_PER_MINUTE,
      60,
    );
    if (wait > 0) {
      return rateLimited(wait);
    }
    const raw = yield* readLargeBody(ctx, { allowEmpty: true, maxBytes: MAX_HEARTBEAT_BYTES });
    const text = new TextDecoder("utf-8", { fatal: false }).decode(raw);
    const host = Option.map(decodeHeartbeat(text), (body) => body.host.trim());
    if (Option.isNone(host) || !HOST_RE.test(host.value)) {
      return json(400, { error: "a machine heartbeat needs one plain host name" });
    }
    const now = yield* Clock.currentTimeMillis;
    const seen = yield* recordHeartbeat(ctx.shared.store.db, actor.principal, host.value, now);
    return json(200, seen);
  });

export interface RealtimeRoutes {
  /** The reply, or `undefined` when no realtime route owns this request. */
  readonly handle: (
    ctx: Ctx,
    method: string,
    path: string,
  ) => Effect.Effect<Reply | undefined, Early | StoreError>;
}

/** Routes for one realtime cartridge. A `disabled` or `removed` one serves nothing. */
export const makeRealtimeRoutes = (cartridge: CartridgeSpec<unknown, unknown>): RealtimeRoutes => {
  const enabled = cartridge.disposition === "enabled";
  return {
    handle: (ctx, method, path) => {
      if (!enabled) {
        return Effect.succeed(undefined);
      }
      const read = method === "GET" || method === "HEAD";
      if (read && path === "/api/events") {
        return events(ctx);
      }
      if (read && path === "/api/events/poll") {
        return poll(ctx);
      }
      if (read && path === "/api/capabilities") {
        return capabilities(ctx);
      }
      if (read && path === "/api/machines") {
        return machines(ctx);
      }
      if (method === "POST" && path === "/api/machines/heartbeat") {
        return heartbeat(ctx);
      }
      return Effect.succeed(undefined);
    },
  };
};

/** The realtime routes of this server. */
export const realtimeRoutes = makeRealtimeRoutes(eventsCartridge());
