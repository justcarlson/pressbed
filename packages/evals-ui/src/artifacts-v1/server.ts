/**
 * The fixture server of the artifact gallery audit. It boots a real `@pressbed/server` child over
 * an empty data directory, then seeds it over HTTP with the bootstrap token: one artifact of each
 * of the six types, a few folders, an archived item and a comment that waits on the agent.
 */
/* oxlint-disable executor/no-error-constructor, executor/no-instanceof-error, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-raw-fetch, executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-redundant-primitive-cast -- child process, socket and fetch boundary */
import { Effect, Schema } from "effect";
import type { Scope } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../files.ts";
import { freePort, signIn, spawnServer, waitHealthy } from "../buttons/seed-extra.ts";
import type { SessionCookie } from "../seed.ts";

export class GalleryAuditServerError extends Schema.TaggedError<GalleryAuditServerError>()(
  "GalleryAuditServerError",
  { message: Schema.String },
) {}

export interface GalleryAuditServer {
  readonly baseUrl: string;
  readonly cookie: SessionCookie;
  readonly titles: ReadonlyArray<string>;
}

const TOKEN = "gallery-audit-token-0123456789";

interface Fixture {
  readonly type: string;
  readonly title: string;
  readonly folder?: string;
  readonly comment?: boolean;
}

/** Enough artifacts to fill two pages of the grid, so "Show more" and the type tabs have work. */
const FIXTURES: ReadonlyArray<Fixture> = [
  { type: "doc", title: "Quarterly planning notes", folder: "Plans", comment: true },
  { type: "sheet", title: "Budget model", folder: "Plans" },
  { type: "design", title: "Landing page artboards", folder: "Design" },
  { type: "slides", title: "Launch review deck", folder: "Design" },
  { type: "whiteboard", title: "Architecture sketch" },
  { type: "page", title: "Release notes" },
  { type: "doc", title: "Onboarding guide" },
  { type: "doc", title: "Incident retrospective", folder: "Plans" },
  { type: "sheet", title: "Support queue metrics" },
  { type: "design", title: "Icon set exploration" },
  { type: "slides", title: "Team offsite agenda" },
  { type: "whiteboard", title: "Roadmap map" },
  { type: "page", title: "Status page" },
  {
    type: "doc",
    title: "A very long artifact title that must truncate instead of pushing the layout wider",
  },
  { type: "sheet", title: "Archived forecast", folder: "Archive" },
];

interface Reply {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const call = async (
  baseUrl: string,
  method: string,
  path: string,
  json?: unknown,
): Promise<Reply> => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json",
      "X-Pressbed": "1",
      ...(json === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: json === undefined ? null : JSON.stringify(json),
  });
  const raw: unknown = await response.json().catch(() => ({}));
  return { status: response.status, body: record(raw) };
};

const seedAll = async (baseUrl: string): Promise<void> => {
  for (const fixture of FIXTURES) {
    const made = await call(baseUrl, "POST", "/api/a", {
      type: fixture.type,
      title: fixture.title,
    });
    const id = String(record(made.body["artifact"])["id"] ?? "");
    if (made.status !== 200 || id === "") {
      throw new Error(`create ${fixture.title}: status ${made.status}`);
    }
    if (fixture.folder !== undefined) {
      const filed = await call(baseUrl, "PATCH", `/api/a/${id}`, { folder: fixture.folder });
      if (filed.status !== 200) {
        throw new Error(`file ${fixture.title}: status ${filed.status}`);
      }
    }
    if (fixture.comment === true) {
      const thread = await call(baseUrl, "POST", `/api/a/${id}/comments`, {
        text: "Please tighten the second section.",
      });
      const commentId = String(record(thread.body["comment"])["id"] ?? "");
      const asked = await call(baseUrl, "POST", `/api/a/${id}/comments/${commentId}/agent`, {
        state: "requested",
      });
      if (thread.status !== 200 || asked.status !== 200) {
        throw new Error(`comment ${fixture.title}: ${thread.status}/${asked.status}`);
      }
    }
  }
};

/** Boot and seed the server. The scope's finalizers stop the child and delete the data. */
export const startGalleryAuditServer = (): Effect.Effect<
  GalleryAuditServer,
  GalleryAuditServerError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-gallery-audit-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, `${TOKEN}\n`);
    const port = yield* freePort.pipe(
      Effect.mapError((error) => new GalleryAuditServerError({ message: error.message })),
    );
    const child = yield* spawnServer(REPO_ROOT, dataDir, tokenFile, port).pipe(
      Effect.mapError((error) => new GalleryAuditServerError({ message: error.message })),
    );
    const baseUrl = `http://127.0.0.1:${port}`;
    yield* waitHealthy(baseUrl, child).pipe(
      Effect.mapError((error) => new GalleryAuditServerError({ message: error.message })),
    );
    yield* Effect.tryPromise({
      try: () => seedAll(baseUrl),
      catch: (cause) =>
        new GalleryAuditServerError({
          message: `seed: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    const cookie = yield* signIn(baseUrl, TOKEN).pipe(
      Effect.mapError((error) => new GalleryAuditServerError({ message: error.message })),
    );
    return { baseUrl, cookie, titles: FIXTURES.map((fixture) => fixture.title) };
  });
