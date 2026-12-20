import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { Schemas } from "@pressbed/core";
import type { Ctx, Reply } from "../src/http/context.ts";
import { uploadGrants } from "../src/http/security.ts";
import type { ServerConfig } from "../src/http/config.ts";
import { verifyHtml } from "@pressbed/ui/verify";
import { buildReferenceCubeHtml } from "@pressbed/ui/viz/reference-cube";
import { handleCheck, handleUpload } from "../src/http/routes/uploads.ts";
import { RateLimiter } from "../src/store/limiters.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import type { Doc } from "../src/store/util.ts";
import { auditCapture, BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const TOKEN = "test-bootstrap-token";

interface Options {
  readonly headers?: Readonly<Record<string, string>>;
  readonly anonymous?: boolean;
  readonly ipLimit?: number;
  readonly keyLimit?: number;
  readonly bearer?: boolean;
}

/** One request context over a Store and a fresh limiter. A body is sent as JSON. */
const request = (
  store: Store["Service"],
  limiter: RateLimiter["Service"],
  handler: (ctx: Ctx) => ReturnType<typeof handleUpload>,
  body: unknown,
  options: Options = {},
) => {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const bytes = new TextEncoder().encode(raw);
  const headers: Record<string, string> = {
    "content-length": String(bytes.length),
    ...(options.bearer === false ? {} : { authorization: `Bearer ${TOKEN}` }),
    ...Object.fromEntries(
      Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    ),
  };
  // oxlint-disable-next-line executor/no-double-cast -- the test config sets only the fields the routes read
  const config = {
    allowAnonymousUploads: options.anonymous === true,
    uploadIpLimit: options.ipLimit ?? 60,
    uploadKeyLimit: options.keyLimit ?? 30,
    auth: new AuthConfig(),
  } as unknown as ServerConfig;
  // oxlint-disable-next-line executor/no-double-cast -- a hand-built Ctx with only the members the routes read
  const ctx = {
    method: "POST",
    path: "/api/uploads",
    routePath: "/api/uploads",
    query: "",
    baseUrl: BASE,
    sourceIp: "203.0.113.9",
    header: (name: string) => headers[name.toLowerCase()],
    headerAll: (name: string) => {
      const value = headers[name.toLowerCase()];
      return value === undefined ? [] : [value];
    },
    readBody: () => Effect.succeed(bytes),
    shared: {
      config,
      store,
      rateLimiter: limiter,
      token: TOKEN,
      writeFence: {
        isReadOnly: Effect.succeed(false),
        set: () => Effect.void,
        admit: <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.map(write, Option.some),
        admitNested: <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.map(write, Option.some),
      },
    },
  } as unknown as Ctx;
  return handler(ctx).pipe(Effect.catchTag("Early", (early) => Effect.succeed<Reply>(early.reply)));
};

const parse = (reply: Reply): Doc =>
  // oxlint-disable-next-line executor/no-json-parse -- test helper reads the reply body
  JSON.parse(new TextDecoder().decode(reply.body ?? new Uint8Array())) as Doc;

const header = (reply: Reply, name: string): string | undefined =>
  reply.headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

/** Run `body` with a fresh Store, limiter and captured audit output at the fixed test time. */
const withServer = <A, E>(
  body: (
    store: Store["Service"],
    limiter: RateLimiter["Service"],
    capture: ReturnType<typeof auditCapture>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      const capture = auditCapture();
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        const limiter = yield* RateLimiter.make;
        return yield* body(store, limiter, capture);
      }).pipe(Effect.provide(storeLayer(join(dir, "data"), capture)));
    }),
  );

const upload = (
  store: Store["Service"],
  limiter: RateLimiter["Service"],
  body: unknown,
  options?: Options,
) => request(store, limiter, handleUpload, body, options);

const check = (
  store: Store["Service"],
  limiter: RateLimiter["Service"],
  body: unknown,
  options?: Options,
) => request(store, limiter, handleCheck, body, options);

describe("POST /api/check", () => {
  it.effect("refuses a caller with no key", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const reply = yield* check(store, limiter, {}, { bearer: false });
        assert.strictEqual(reply.status, 401);
        assert.deepStrictEqual(parse(reply), { ok: false, error: "Missing or invalid API token." });
      }),
    ),
  );

  it.effect("reports the account and limits, in Python key order", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const reply = yield* check(store, limiter, "", {
          anonymous: true,
          bearer: false,
          headers: { "Content-Length": "0" },
        });
        assert.strictEqual(reply.status, 200);
        assert.deepStrictEqual(
          reply.headers.map(([name]) => name),
          ["Content-Type", "Cache-Control", "X-Content-Type-Options", "Content-Length"],
        );
        const report = parse(reply);
        assert.deepStrictEqual(Object.keys(report), [
          "ok",
          "account",
          "flags",
          "limits",
          "capabilities",
        ]);
        assert.deepStrictEqual(report["account"], {
          id: "anonymous",
          name: "Anonymous",
          apiKeyName: "Anonymous",
        });
        assert.deepStrictEqual(report["limits"], { maxBytes: 524288, maxPages: 50 });
        const capabilities = report["capabilities"] as Doc;
        assert.strictEqual(capabilities["inlineScripts"], false);
        assert.strictEqual(capabilities["customUrls"], false);
        assert.strictEqual(capabilities["multiPage"], true);
      }),
    ),
  );

  it.effect("validates html and lists the pages", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const html = page("Plan", "<p>hello</p>");
        const report = parse(yield* check(store, limiter, { html }));
        assert.strictEqual(report["ok"], true);
        assert.deepStrictEqual(Object.keys(report), [
          "ok",
          "account",
          "flags",
          "limits",
          "capabilities",
          "totalBytes",
          "pages",
          "issues",
          "errors",
          "warnings",
        ]);
        assert.strictEqual(report["totalBytes"], new TextEncoder().encode(html).length);
        const pages = report["pages"] as ReadonlyArray<Doc>;
        assert.deepStrictEqual(pages, [
          {
            path: "index.html",
            bytes: new TextEncoder().encode(html).length,
            title: "Plan",
            hasScripts: false,
          },
        ]);
      }),
    ),
  );

  it.effect("turns a themes or input error into an invalid-input issue", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const report = parse(yield* check(store, limiter, { content: "# Hi", html: "<p>x</p>" }));
        const message = "Send content, html, or files, not multiple.";
        assert.strictEqual(report["ok"], false);
        assert.deepStrictEqual(report["issues"], [
          { level: "error", code: "invalid-input", message, count: 1 },
        ]);
        assert.deepStrictEqual(report["errors"], [message]);
        assert.deepStrictEqual(report["warnings"], []);
        const files = parse(yield* check(store, limiter, { files: "nope" }));
        assert.deepStrictEqual(files["errors"], ["files must be a list."]);
      }),
    ),
  );

  it.effect("reports slug status, and refuses a custom URL to an anonymous caller", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const free = parse(yield* check(store, limiter, { slug: "  My-Plan " }));
        assert.deepStrictEqual(free["slug"], { slug: "my-plan", status: "available" });
        assert.strictEqual(free["ok"], true);
        const anon = parse(
          yield* check(store, limiter, { slug: "my-plan" }, { anonymous: true, bearer: false }),
        );
        assert.deepStrictEqual(anon["slug"], {
          slug: "my-plan",
          status: "unavailable",
          message: "Custom URLs require an authenticated account.",
        });
        assert.strictEqual(anon["ok"], false);
        const bad = parse(yield* check(store, limiter, { slug: 5 }));
        assert.strictEqual((bad["slug"] as Doc)["status"], "unavailable");
        assert.strictEqual(bad["ok"], false);
      }),
    ),
  );

  it.effect("answers 400 for a body that is not JSON", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const reply = yield* check(store, limiter, "{nope");
        assert.strictEqual(reply.status, 400);
        assert.deepStrictEqual(parse(reply), {
          ok: false,
          error: "Request body must be valid UTF-8 JSON.",
        });
      }),
    ),
  );
});

describe("POST /api/uploads", () => {
  it.effect("refuses a caller with no key, and limits by IP with Retry-After", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const none = yield* upload(store, limiter, {}, { bearer: false });
        assert.strictEqual(none.status, 401);
        const html = page("One", "<p>1</p>");
        const first = yield* upload(store, limiter, { html }, { ipLimit: 1 });
        assert.strictEqual(first.status, 201);
        const second = yield* upload(store, limiter, { html }, { ipLimit: 1 });
        assert.strictEqual(second.status, 429);
        assert.deepStrictEqual(parse(second), { ok: false, error: "Rate limit exceeded." });
        assert.match(header(second, "Retry-After") ?? "", /^[0-9]+$/);
        assert.strictEqual(second.headers.at(-1)?.[0], "Retry-After");
      }),
    ),
  );

  it.effect("creates a draft with 201, replays it with 200, and audits the upload", () =>
    withServer((store, limiter, capture) =>
      Effect.gen(function* () {
        const html = page("Plan", "<p>hello</p>");
        const headers = { "Idempotency-Key": "key-1" };
        const created = yield* upload(store, limiter, { html, filename: "plan.html" }, { headers });
        assert.strictEqual(created.status, 201);
        const body = parse(created);
        assert.strictEqual(body["ok"], true);
        assert.isUndefined(body["created"]);
        assert.strictEqual(body["workspace"], "owner");
        assert.strictEqual(body["visibility"], "link");
        assert.strictEqual(body["viewerAuthMode"], "network");
        // The harness page has no viewport meta, so the validator warns once.
        assert.deepStrictEqual(
          (body["warnings"] as ReadonlyArray<string>).map((text) =>
            text.startsWith("No viewport meta tag found"),
          ),
          [true],
        );
        assert.strictEqual(body["shareUrl"], `${String(body["publicUrl"])}/share`);
        const keys = Object.keys(body);
        assert.strictEqual(keys[0], "ok");
        assert.deepStrictEqual(keys.slice(-5), [
          "workspace",
          "visibility",
          "viewerAuthMode",
          "warnings",
          "shareUrl",
        ]);
        const replay = yield* upload(store, limiter, { html, filename: "plan.html" }, { headers });
        assert.strictEqual(replay.status, 200);
        assert.strictEqual(parse(replay)["draftId"], body["draftId"]);
        const events = capture.lines.filter((entry) => entry.line.includes("draft.upload"));
        assert.isAbove(events.length, 0);
      }),
    ),
  );

  it.effect("refuses sharing and custom URLs to an anonymous caller", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const options = { anonymous: true, bearer: false } as const;
        const html = page("Anon", "<p>a</p>");
        const ok = yield* upload(store, limiter, { html }, options);
        assert.strictEqual(ok.status, 201);
        const slug = yield* upload(store, limiter, { html, slug: "mine" }, options);
        assert.strictEqual(slug.status, 403);
        assert.deepStrictEqual(parse(slug), {
          ok: false,
          error: "Custom URLs require an authenticated account.",
        });
        const sharing = yield* upload(store, limiter, { html, visibility: "link" }, options);
        assert.strictEqual(sharing.status, 403);
        assert.deepStrictEqual(parse(sharing), {
          ok: false,
          error: "Sharing options require an authenticated account.",
        });
      }),
    ),
  );

  it.effect("answers 422 with errors, warnings and issues for an invalid page", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const reply = yield* upload(store, limiter, {});
        assert.strictEqual(reply.status, 422);
        const body = parse(reply);
        assert.deepStrictEqual(Object.keys(body), ["ok", "errors", "warnings", "issues"]);
        assert.strictEqual(body["ok"], false);
        assert.isAbove((body["errors"] as ReadonlyArray<unknown>).length, 0);
        const text = yield* upload(store, limiter, { content: "  " });
        assert.strictEqual(text.status, 422);
        assert.deepStrictEqual(parse(text), {
          ok: false,
          error: "Content must be a nonempty string",
        });
        const both = yield* upload(store, limiter, { files: [], html: "x" });
        assert.deepStrictEqual(parse(both), { ok: false, error: "Send html or files, not both." });
        const theme = yield* upload(store, limiter, { html: "x", theme: "auto" });
        assert.deepStrictEqual(parse(theme), {
          ok: false,
          error: "Theme options require Markdown or text content",
        });
      }),
    ),
  );

  it.effect("keeps Python's order for the theme option checks", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const message = (body: unknown) =>
          upload(store, limiter, body).pipe(Effect.map((reply) => parse(reply)["error"]));
        assert.strictEqual(
          yield* message({ content: "# Hi", format: null }),
          "Format must be markdown or text",
        );
        assert.strictEqual(
          yield* message({ content: "# Hi", layout: 3 }),
          "Unknown layout. Supported layouts: reading, brief",
        );
        assert.strictEqual(
          yield* message({ content: "# Hi", format: "text", layout: "brief" }),
          "The brief layout requires Markdown content",
        );
        assert.strictEqual(
          yield* message({ content: "# Hi", filename: 5, mode: "neon" }),
          "Filename must be a string",
        );
        assert.strictEqual(
          yield* message({ content: "# Hi", mode: 7 }),
          "Mode must be auto, light, or dark",
        );
        assert.strictEqual(
          yield* message({ content: "# Hi", theme: 7 }),
          "Invalid theme or document type",
        );
        assert.strictEqual(
          yield* message({ content: "# Hi", typography: 7 }),
          "Unknown typography preset. List presets with tailplan typography --json",
        );
      }),
    ),
  );

  it.effect("uploads Markdown content and freezes the theme into the metadata", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const reply = yield* upload(store, limiter, {
          content: "# Title\n\nSome *text*.",
          filename: "notes.md",
        });
        assert.strictEqual(reply.status, 201);
        const body = parse(reply);
        const theme = body["theme"] as Doc | undefined;
        assert.strictEqual(theme?.["layout"], "reading");
      }),
    ),
  );

  it.effect("stores a custom URL, tags, favorite and metadata, then updates by slug", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const html = page("Plan", "<p>v1</p>");
        const first = yield* upload(store, limiter, {
          html,
          slug: " Team-Plan ",
          tags: ["B", "a"],
          favorite: true,
          description: "  A   plan \n here ",
          metadata: { gitBranch: " main ", gitDirty: true, unknown: "x" },
        });
        assert.strictEqual(first.status, 201);
        const body = parse(first);
        const draft = yield* store.resolveDraft("team-plan");
        assert.strictEqual(draft?.["draftId"], body["draftId"]);
        assert.strictEqual(draft?.["description"], "A plan here");
        const detail = yield* store.draftDetailAny("team-plan", BASE);
        const version = (detail["versions"] as ReadonlyArray<Doc>)[0] as Doc;
        assert.strictEqual(version["gitBranch"], "main");
        assert.strictEqual(version["gitDirty"], true);
        assert.isFalse("unknown" in version);
        const second = yield* upload(store, limiter, {
          html: page("Plan", "<p>v2</p>"),
          slug: "team-plan",
        });
        assert.strictEqual(second.status, 200);
        assert.strictEqual(parse(second)["draftId"], body["draftId"]);
        assert.strictEqual(parse(second)["versionNumber"], 2);
      }),
    ),
  );

  it.effect("maps bad request fields to Python's status codes and messages", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const html = page("Bad", "<p>b</p>");
        const run = (extra: Doc, options?: Options) =>
          upload(store, limiter, { html, ...extra }, options).pipe(
            Effect.map((reply) => [reply.status, parse(reply)["error"]] as const),
          );
        assert.deepStrictEqual(yield* run({ filename: 5 }), [400, "filename must be a string."]);
        assert.deepStrictEqual(yield* run({ filename: "\ud800" }), [
          400,
          "filename contains invalid Unicode.",
        ]);
        assert.deepStrictEqual(yield* run({ draftId: "Nope!" }), [400, "draftId is invalid."]);
        assert.deepStrictEqual(yield* run({}, { headers: { "Idempotency-Key": "bad key" } }), [
          400,
          "Idempotency-Key is invalid.",
        ]);
        assert.deepStrictEqual(yield* run({ favorite: "yes" }), [
          400,
          "favorite must be true or false.",
        ]);
        assert.deepStrictEqual(yield* run({ tags: "a" }), [422, "tags must be a list."]);
        assert.deepStrictEqual(yield* run({ slug: "" }), [422, Schemas.slugProblem("")]);
        assert.deepStrictEqual(yield* run({ visibility: "world" }), [
          422,
          "visibility must be private, workspace, authenticated, or link.",
        ]);
        assert.deepStrictEqual(yield* run({ visibility: ["link"] }), [
          400,
          "Upload metadata is invalid.",
        ]);
        assert.deepStrictEqual(yield* run({ workspace: "Bad Name" }), [
          422,
          "workspace must be a lowercase workspace name.",
        ]);
        const grants = uploadGrants("x");
        assert.deepStrictEqual(yield* run({ grants: "x" }), [
          422,
          grants.ok ? undefined : grants.error,
        ]);
        assert.deepStrictEqual(yield* run({ metadata: null }), [
          400,
          "Upload metadata is invalid.",
        ]);
        assert.deepStrictEqual(yield* run({ metadata: [] }), [400, "Upload metadata is invalid."]);
        assert.deepStrictEqual(yield* run({ description: "\udc00" }), [
          400,
          "Upload metadata is invalid.",
        ]);
      }),
    ),
  );

  it.effect("answers 409 for a reused key and 404 for a missing draft", () =>
    withServer((store, limiter) =>
      Effect.gen(function* () {
        const headers = { "Idempotency-Key": "same-key" };
        const first = yield* upload(store, limiter, { html: page("A", "<p>a</p>") }, { headers });
        assert.strictEqual(first.status, 201);
        const clash = yield* upload(store, limiter, { html: page("B", "<p>b</p>") }, { headers });
        assert.strictEqual(clash.status, 409);
        const clashBody = parse(clash);
        assert.strictEqual(clashBody["ok"], false);
        assert.isString(clashBody["error"]);
        const missing = yield* upload(store, limiter, {
          html: page("C", "<p>c</p>"),
          draftId: "abcdef123456",
        });
        assert.strictEqual(missing.status, 404);
        assert.deepStrictEqual(parse(missing), { ok: false, error: "Draft not found." });
      }),
    ),
  );

  it.effect("records an audit event for each new grant", () =>
    withServer((store, limiter, capture) =>
      Effect.gen(function* () {
        const reply = yield* upload(store, limiter, {
          html: page("Shared", "<p>s</p>"),
          visibility: "workspace",
          workspace: "default",
          grants: [{ type: "email", value: "Reader@Example.com", role: "viewer" }],
        });
        assert.strictEqual(reply.status, 201);
        const body = parse(reply);
        assert.strictEqual(body["visibility"], "workspace");
        assert.isAbove(
          capture.lines.filter((entry) => entry.line.includes("sharing.grant")).length,
          0,
        );
      }),
    ),
  );

  it.effect(
    "applies pack/archetype/mode overrides on HTML and preserves interactive=viz runtime bytes",
    () =>
      withServer((store, limiter) =>
        Effect.gen(function* () {
          const html = page("Grid Override", "<main><h1>Override</h1><p>Body</p></main>");
          const reply = yield* upload(store, limiter, {
            html,
            pack: "studio",
            archetype: "article",
            mode: "dark",
          });
          assert.strictEqual(reply.status, 201);
          const body = parse(reply);
          const source = yield* store.getSource(String(body["draftId"]), BASE);
          assert.isDefined(source);
          const storedPages = (source?.["pages"] as ReadonlyArray<Doc>) ?? [];
          const storedHtml = String(storedPages[0]?.["html"] ?? "");
          assert.include(storedHtml, 'content="1 pack=studio archetype=article mode=dark"');
          assert.include(storedHtml, "@layer tp.pack{");
          assert.include(storedHtml, 'content="#1f2428"');

          // Re-stamping an interactive=viz document must preserve script runtime bytes & SHA-256 untouched.
          const cubeHtml = buildReferenceCubeHtml();
          const bundleRe =
            /<script data-pb-viz-bundle data-pb-viz-sha256="([0-9a-f]{64})">([\s\S]*?)<\/script>/u;
          const originalBundle = bundleRe.exec(cubeHtml)?.[0];
          assert.isDefined(originalBundle);
          const vizReply = yield* upload(store, limiter, {
            html: cubeHtml,
            pack: "index",
            archetype: "report",
          });
          assert.strictEqual(vizReply.status, 201);
          const vizBody = parse(vizReply);
          const vizSource = yield* store.getSource(String(vizBody["draftId"]), BASE);
          assert.isDefined(vizSource);
          const vizPages = (vizSource?.["pages"] as ReadonlyArray<Doc>) ?? [];
          const vizStoredHtml = String(vizPages[0]?.["html"] ?? "");
          assert.include(vizStoredHtml, originalBundle ?? "");
          assert.isTrue(verifyHtml(vizStoredHtml).ok);

          const bad = yield* upload(store, limiter, { html, pack: "neon" });
          assert.strictEqual(bad.status, 422);
          assert.include(String(parse(bad)["error"] ?? ""), "Unknown pack: neon");

          // Root data-ui-mode="light" must not defeat an explicit mode="dark" override,
          // and a script template containing <meta name="pressbed-ui"> must never be rewritten.
          const rootModeHtml =
            '<!doctype html><html lang="en" data-ui-mode="light"><head><meta charset="utf-8">' +
            '<meta name="pressbed-ui" content="1 pack=press archetype=article mode=light">' +
            "<title>Mode override</title></head><body><main><h1>Hi</h1></main>" +
            '<script>const tpl = \'<meta name="pressbed-ui" content="1 pack=grid">\';</script></body></html>';
          const modeReply = yield* upload(store, limiter, {
            html: rootModeHtml,
            pack: "studio",
            archetype: "article",
            mode: "dark",
          });
          assert.strictEqual(modeReply.status, 201);
          const modeSrc = yield* store.getSource(String(parse(modeReply)["draftId"]), BASE);
          const modeStoredHtml = String(
            ((modeSrc?.["pages"] as ReadonlyArray<Doc>) ?? [])[0]?.["html"] ?? "",
          );
          assert.include(modeStoredHtml, 'content="#1f2428"');
          assert.include(
            modeStoredHtml,
            'const tpl = \'<meta name="pressbed-ui" content="1 pack=grid">\';',
          );

          // Updating a Markdown draft without design flags preserves its saved pack & archetype.
          const mdV1 = yield* upload(store, limiter, {
            content: "# Portfolio v1\n\nBody.",
            filename: "portfolio.md",
            pack: "studio",
            archetype: "portfolio",
          });
          assert.strictEqual(mdV1.status, 201);
          const mdDraftId = String(parse(mdV1)["draftId"]);
          const mdV2 = yield* upload(store, limiter, {
            content: "# Portfolio v2\n\nUpdated body.",
            filename: "portfolio.md",
            draftId: mdDraftId,
          });
          assert.strictEqual(mdV2.status, 200);
          const v2Theme = parse(mdV2)["theme"] as Doc | undefined;
          assert.strictEqual(v2Theme?.["pack"], "studio");
          assert.strictEqual(v2Theme?.["archetype"], "portfolio");

          // Updating a warm-editorial draft preserves byte-identical HTML on retries and stays warm-editorial on edits.
          const legacyV1 = yield* upload(store, limiter, {
            content: "# Legacy v1\n\nBody.",
            filename: "legacy.md",
            theme: "warm-editorial",
          });
          assert.strictEqual(legacyV1.status, 201);
          const legacyId = String(parse(legacyV1)["draftId"]);
          const legacyRetryFlagged = yield* upload(store, limiter, {
            content: "# Legacy v1\n\nBody.",
            filename: "legacy.md",
            theme: "warm-editorial",
            draftId: legacyId,
          });
          assert.strictEqual(legacyRetryFlagged.status, 200);
          assert.strictEqual(parse(legacyRetryFlagged)["unchanged"], true);
          assert.strictEqual(parse(legacyRetryFlagged)["versionNumber"], 1);
          const legacyRetryUnflagged = yield* upload(store, limiter, {
            content: "# Legacy v1\n\nBody.",
            filename: "legacy.md",
            draftId: legacyId,
          });
          assert.strictEqual(legacyRetryUnflagged.status, 200);
          assert.strictEqual(parse(legacyRetryUnflagged)["unchanged"], true);
          assert.strictEqual(parse(legacyRetryUnflagged)["versionNumber"], 1);
          const legacyV2 = yield* upload(store, limiter, {
            content: "# Legacy v2\n\nUpdated body.",
            filename: "legacy.md",
            draftId: legacyId,
          });
          assert.strictEqual(legacyV2.status, 200);
          assert.strictEqual(parse(legacyV2)["versionNumber"], 2);
          const legacyV2Theme = parse(legacyV2)["theme"] as Doc | undefined;
          assert.strictEqual(legacyV2Theme?.["id"], "warm-editorial");
          assert.isUndefined(legacyV2Theme?.["archetype"]);
          const legacyV3 = yield* upload(store, limiter, {
            content: "# Legacy v3\n\nThird body.",
            filename: "legacy.md",
            draftId: legacyId,
          });
          assert.strictEqual(legacyV3.status, 200);
          assert.strictEqual(
            (parse(legacyV3)["theme"] as Doc | undefined)?.["id"],
            "warm-editorial",
          );

          // Repeating with pack: "warm-editorial" also stays byte-identical on unflagged retry.
          const legacyPackV1 = yield* upload(store, limiter, {
            content: "# Legacy pack v1\n\nBody.",
            filename: "legacy-pack.md",
            pack: "warm-editorial",
          });
          assert.strictEqual(legacyPackV1.status, 201);
          const legacyPackId = String(parse(legacyPackV1)["draftId"]);
          const legacyPackRetry = yield* upload(store, limiter, {
            content: "# Legacy pack v1\n\nBody.",
            filename: "legacy-pack.md",
            draftId: legacyPackId,
          });
          assert.strictEqual(legacyPackRetry.status, 200);
          assert.strictEqual(parse(legacyPackRetry)["unchanged"], true);
          assert.strictEqual(parse(legacyPackRetry)["versionNumber"], 1);

          // A Markdown draft created with explicit theme: "studio" (no archetype) stays studio on retries and edits.
          const studioThemeV1 = yield* upload(store, limiter, {
            content: "# Studio theme v1\n\nBody.",
            filename: "studio-theme.md",
            theme: "studio",
          });
          assert.strictEqual(studioThemeV1.status, 201);
          const studioThemeId = String(parse(studioThemeV1)["draftId"]);
          const studioThemeRetry = yield* upload(store, limiter, {
            content: "# Studio theme v1\n\nBody.",
            filename: "studio-theme.md",
            draftId: studioThemeId,
          });
          assert.strictEqual(studioThemeRetry.status, 200);
          assert.strictEqual(parse(studioThemeRetry)["unchanged"], true);
          assert.strictEqual(parse(studioThemeRetry)["versionNumber"], 1);
          const studioThemeV2 = yield* upload(store, limiter, {
            content: "# Studio theme v2\n\nUpdated body.",
            filename: "studio-theme.md",
            draftId: studioThemeId,
          });
          assert.strictEqual(studioThemeV2.status, 200);
          assert.strictEqual(parse(studioThemeV2)["versionNumber"], 2);
          const studioThemeV2Meta = parse(studioThemeV2)["theme"] as Doc | undefined;
          assert.strictEqual(studioThemeV2Meta?.["id"], "studio");
          assert.strictEqual(studioThemeV2Meta?.["pack"], "studio");
          assert.isUndefined(studioThemeV2Meta?.["archetype"]);
        }),
      ),
  );
});
