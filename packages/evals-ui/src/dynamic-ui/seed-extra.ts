/**
 * The seeded fixture server of the dynamic-UI evaluator. It boots the button evaluator's server (a
 * child process, `node <dir>/packages/server/src/main.ts`, over a seeded data directory) and adds
 * one more draft: a six-tag draft whose tag chips wrap to two rows or more on a narrow phone. The
 * extra draft goes in through a second store handle on the same SQLite file.
 */
/* oxlint-disable executor/no-error-constructor, executor/no-instanceof-error, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-try-catch-or-throw, executor/no-redundant-primitive-cast -- store boundary */
import { NodeServices } from "@effect/platform-node";
import { AuditSink, layer as auditLayer } from "@pressbed/core/audit";
import { Store } from "@pressbed/server";
import { Effect, Layer, Schema } from "effect";
import type { Scope } from "effect";
import { startButtonEvalServer } from "../buttons/seed-extra.ts";
import type { ButtonEvalServer } from "../buttons/seed-extra.ts";
import type { SessionCookie } from "../seed.ts";
import { TAGS6 } from "./matrix.ts";
import type { SurfaceIds } from "./matrix.ts";

export class DynamicSeedError extends Schema.TaggedError<DynamicSeedError>()("DynamicSeedError", {
  message: Schema.String,
}) {}

export interface DynamicEvalServer {
  readonly baseUrl: string;
  readonly ownerCookie: SessionCookie;
  readonly emptyCookie: SessionCookie;
  readonly viewerCookie: SessionCookie;
  readonly ids: SurfaceIds;
  readonly dataDir: string;
}

const TAGS6_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  "<title>Post-quantum protocol review</title></head><body>" +
  "<h1>Post-quantum protocol review</h1>" +
  "<p>Synthetic fixture content for a draft that carries six tags.</p></body></html>";

const addTagsDraft = (dataDir: string, baseUrl: string) =>
  Effect.gen(function* () {
    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
    const audit = auditLayer({ release: "evals-ui-dynamic", hmacKey: "evals-ui-hmac-key" }).pipe(
      Layer.provide(sink),
    );
    const base = Layer.mergeAll(audit, NodeServices.layer);
    const services = yield* Layer.build(
      Layer.mergeAll(base, Store.layer(dataDir).pipe(Layer.provide(base))),
    );
    return yield* Effect.gen(function* () {
      const store = yield* Store;
      const stored = yield* store
        .upsert({
          html: TAGS6_HTML,
          baseUrl,
          accountId: "local",
          draftId: null,
          description: "A draft with six tags, so the tag chips wrap on a narrow screen.",
          tags: [...TAGS6],
          visibility: "workspace",
        })
        .pipe(Effect.orDie);
      return String(stored["draftId"]);
    }).pipe(Effect.provideContext(services));
  });

/** Boot the seeded server. The scope's finalizers stop the child and delete the data. */
export const startDynamicEvalServer = (
  options: { readonly candidateDir?: string | undefined } = {},
): Effect.Effect<DynamicEvalServer, DynamicSeedError, Scope.Scope> =>
  Effect.gen(function* () {
    const server: ButtonEvalServer = yield* startButtonEvalServer({
      candidateDir: options.candidateDir,
    }).pipe(Effect.mapError((error) => new DynamicSeedError({ message: error.message })));
    const tags6 = yield* addTagsDraft(server.dataDir, server.baseUrl).pipe(
      Effect.mapError((error) => new DynamicSeedError({ message: `tags6: ${String(error)}` })),
    );
    return {
      baseUrl: server.baseUrl,
      ownerCookie: server.ownerCookie,
      emptyCookie: server.emptyCookie,
      viewerCookie: server.viewerCookie,
      ids: {
        livingWithGit: server.ids.livingWithGit,
        tags6,
        shared: server.ids.shared,
        responsive: server.ids.responsive,
        pendingCode: server.pendingCode,
      },
      dataDir: server.dataDir,
    };
  });
