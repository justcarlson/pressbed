/**
 * The Worker bundle in real workerd (through Miniflare), with a real Durable Object SQLite: boot,
 * health, publish, view, share, the READ_ONLY fence, Cloudflare Access sign-in, and the stateful
 * move between Node (SQLite + files) and the Durable Object.
 */
import { assert, afterAll, beforeAll, describe, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { PreviewPng, PreviewPngV2, PreviewPngV3 } from "@pressbed/core";
import {
  SnapshotJson,
  exportSnapshot,
  importSnapshot,
  verifyParity,
} from "@pressbed/server/portable";
import type { Snapshot } from "@pressbed/server/portable";
import { Store } from "../../server/src/store/store.ts";
import { BASE, copySeed, page, storeLayer, tempDir } from "../../server/test/support/harness.ts";
import { buildWorker, workerBuildId } from "../build.ts";

const TOKEN = "worker-token-0123456789-abcdefghij";
const ORIGIN = "https://pressbed.example.com";
const TEAM = "acme.cloudflareaccess.com";
const AUD = "0123456789abcdef0123456789abcdef";

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) ? (value as Readonly<Record<string, unknown>>) : {};
const decodeLoose = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const parse = (text: string): Readonly<Record<string, unknown>> => asRecord(decodeLoose(text));

// --- a signing key and the JWKS that Cloudflare Access would publish -------------------------------

interface AccessKey {
  readonly privateKey: KeyObject;
  readonly kid: string;
  readonly jwks: string;
}

const accessKey = (kid: string): AccessKey => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
  return { privateKey, kid, jwks: JSON.stringify({ keys: [jwk] }) };
};

const b64 = (value: string | Uint8Array): string => Buffer.from(value).toString("base64url");

const accessJwt = (
  key: AccessKey,
  claims: Readonly<Record<string, unknown>>,
  header: Readonly<Record<string, unknown>> = {},
): string => {
  const head = b64(JSON.stringify({ alg: "RS256", kid: key.kid, typ: "JWT", ...header }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64(
    JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], iat: now, exp: now + 600, ...claims }),
  );
  const signature = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key.privateKey);
  return `${head}.${body}.${b64(signature)}`;
};

// --- Miniflare ------------------------------------------------------------------------------------

const instance = async (
  script: string,
  bindings: Record<string, string>,
  outbound?: (request: Request) => Response,
  persist?: string,
): Promise<Miniflare> => {
  const mf = new Miniflare({
    modules: true,
    script: readFileSync(script, "utf8"),
    scriptPath: script,
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { PRESSBED: { className: "PressbedDO", useSQLite: true } },
    bindings,
    ...(outbound === undefined ? {} : { outboundService: outbound }),
    ...(persist === undefined ? {} : { durableObjectsPersist: persist }),
  });
  await mf.ready;
  return mf;
};

interface Call {
  readonly method?: string;
  readonly token?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** The caller sets Content-Type itself. */
  readonly raw?: boolean;
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly headers: { get(name: string): string | null; getSetCookie(): Array<string> };
}

/** Run `use` over a fresh instance and dispose it afterwards, pass or fail. */
const withInstance = <A>(
  script: string,
  bindings: Record<string, string>,
  use: (instance: Miniflare) => Promise<A>,
  persist?: string,
): Promise<A> =>
  Effect.runPromise(
    Effect.acquireUseRelease(
      Effect.promise(() => instance(script, bindings, undefined, persist)),
      (created) => Effect.promise(() => use(created)),
      (created) => Effect.promise(() => created.dispose()),
    ),
  );

const call = async (mf: Miniflare, path: string, options: Call = {}): Promise<Answer> => {
  const token = options.token === undefined ? TOKEN : options.token;
  const headers: Record<string, string> = { ...options.headers };
  if (token !== null) {
    headers["authorization"] = `Bearer ${token}`;
  }
  if (options.body !== undefined && options.raw !== true) {
    headers["content-type"] = "application/json";
  }
  const response = await mf.dispatchFetch(`${ORIGIN}${path}`, {
    method: options.method ?? "GET",
    redirect: "manual",
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
};

const upload = (
  mf: Miniflare,
  html: string,
  filename: string,
  extra: Record<string, unknown> = {},
) =>
  call(mf, "/api/uploads", {
    method: "POST",
    body: JSON.stringify({ html, filename, ...extra }),
  });

// --- tests ----------------------------------------------------------------------------------------

let script = "";
let mf: Miniflare;

beforeAll(async () => {
  script = await buildWorker();
  mf = await instance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN });
}, 180_000);

afterAll(async () => {
  await mf.dispose();
});

describe("Worker on workerd", { timeout: 30_000 }, () => {
  it("serves health, readiness, the home page and the hashed dashboard asset", async () => {
    const health = await call(mf, "/healthz", { token: null });
    assert.strictEqual(health.status, 200);
    assert.isTrue(parse(health.text)["ok"] === true);
    const ready = await call(mf, "/readyz", { token: null });
    assert.strictEqual(ready.status, 200);
    const home = await call(mf, "/", { token: null });
    assert.strictEqual(home.status, 200);
    const asset =
      /\/assets\/dashboard\.[0-9a-f]{8}\.js/u.exec(home.text) ??
      /\/assets\/[\w.-]+\.js/u.exec(home.text);
    const path = asset?.[0];
    if (path !== undefined) {
      const script = await call(mf, path, { token: null });
      assert.strictEqual(script.status, 200);
      assert.include(script.headers.get("content-type") ?? "", "javascript");
    }
  });

  it("gzips a hashed text asset only when the client accepts gzip", async () => {
    const mark = readFileSync(
      new URL("../../../tailplan_web/static/tailplan-mark.svg", import.meta.url),
    );
    const sha8 = createHash("sha256").update(mark).digest("hex").slice(0, 8);
    const path = `/assets/tailplan-mark.${sha8}.svg`;
    const plain = await call(mf, path, { token: null, headers: { "accept-encoding": "identity" } });
    assert.strictEqual(plain.status, 200);
    assert.isNull(plain.headers.get("content-encoding"));
    assert.isNull(plain.headers.get("mf-content-encoding"));
    assert.strictEqual(plain.headers.get("vary"), "Accept-Encoding");
    assert.strictEqual(plain.text, mark.toString("utf8"));
    const gzipped = await call(mf, path, { token: null, headers: { "accept-encoding": "gzip" } });
    assert.strictEqual(gzipped.status, 200);
    // Miniflare decodes the body and reports the wire encoding as `MF-Content-Encoding`.
    const encoding =
      gzipped.headers.get("content-encoding") ?? gzipped.headers.get("mf-content-encoding");
    assert.strictEqual(encoding, "gzip");
    assert.isBelow(Number(gzipped.headers.get("content-length")), mark.length);
    assert.strictEqual(gzipped.headers.get("vary"), "Accept-Encoding");
    assert.strictEqual(gzipped.text, mark.toString("utf8"));
  });

  it("publishes, lists, views and shares a draft", async () => {
    const created = await upload(
      mf,
      page("Worker page", "<p>hello from workerd</p>"),
      "worker.html",
    );
    assert.strictEqual(created.status, 201);
    const body = parse(created.text);
    const id = String(body["draftId"]);
    assert.match(String(body["publicUrl"]), new RegExp(`^${ORIGIN}/d/${id}$`, "u"));

    const list = await call(mf, "/api/drafts");
    assert.strictEqual(list.status, 200);
    assert.include(list.text, id);

    const view = await call(mf, `/d/${id}`);
    assert.strictEqual(view.status, 200);
    assert.include(view.text, "hello from workerd");
    const raw = await call(mf, `/d/${id}/raw`);
    assert.strictEqual(raw.status, 200);

    // Private by owner: an anonymous reader gets nothing until the link is shared.
    await call(mf, `/api/drafts/${id}/sharing`, {
      method: "POST",
      body: JSON.stringify({ visibility: "private" }),
    });
    const hidden = await call(mf, `/d/${id}`, { token: null });
    assert.notStrictEqual(hidden.status, 200);
    const shared = await call(mf, `/api/drafts/${id}/sharing`, {
      method: "POST",
      body: JSON.stringify({ visibility: "link" }),
    });
    assert.strictEqual(shared.status, 200);
    const open = await call(mf, `/d/${id}`, { token: null });
    assert.strictEqual(open.status, 200);
    assert.include(open.text, "hello from workerd");

    // A new version keeps the draft and bumps the number.
    const again = await upload(mf, page("Worker page", "<p>second version</p>"), "worker.html", {
      draftId: id,
    });
    assert.strictEqual(again.status, 200);
    assert.strictEqual(parse(again.text)["versionNumber"], 2);
    assert.include((await call(mf, `/d/${id}`)).text, "second version");
  });

  it("publishes a multi-page site and serves its inner page", async () => {
    const created = await call(mf, "/api/uploads", {
      method: "POST",
      body: JSON.stringify({
        files: [
          { path: "index.html", html: page("Site", '<a href="inner.html">inner</a>') },
          { path: "inner.html", html: page("Inner", "<p>inner page</p>") },
        ],
        filename: "site.html",
      }),
    });
    assert.strictEqual(created.status, 201, created.text);
    const id = String(parse(created.text)["draftId"]);
    const inner = await call(mf, `/d/${id}/inner.html`);
    assert.strictEqual(inner.status, 200);
    assert.include(inner.text, "inner page");
  });

  it("refuses a client that claims a Tailscale identity", async () => {
    const forged = await call(mf, "/api/me", {
      token: null,
      headers: { "Tailscale-User-Login": "owner@example.com", "Tailscale-User-Name": "Owner" },
    });
    assert.strictEqual(forged.status, 401);
  });

  it("rejects a request without a usable bearer token", async () => {
    assert.strictEqual((await call(mf, "/api/drafts", { token: null })).status, 401);
    assert.strictEqual((await call(mf, "/api/drafts", { token: "wrong-token" })).status, 401);
  });

  it("advertises static artifacts and no event stream, and keeps the machine routes", async () => {
    const caps = await call(mf, "/api/capabilities");
    assert.strictEqual(caps.status, 200);
    const body = parse(caps.text);
    assert.strictEqual(body["sse"], false);
    assert.strictEqual(body["poll"], false);
    assert.strictEqual(body["artifacts"], "static");
    assert.strictEqual((await call(mf, "/api/capabilities", { token: null })).status, 401);
    assert.strictEqual((await call(mf, "/api/events")).status, 404);
    const beat = await call(mf, "/api/machines/heartbeat", {
      method: "POST",
      body: JSON.stringify({ host: "worker-box" }),
    });
    assert.strictEqual(beat.status, 200, beat.text);
    assert.include((await call(mf, "/api/machines")).text, "worker-box");
  });

  it("stops a chunked body at the cap with 413, though it has no Content-Length", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 101 MiB in all: the Worker must stop reading near 100 MiB.
        if (sent >= 101) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    // `duplex` is a real fetch option that the workers types do not list.
    const init: NonNullable<Parameters<Miniflare["dispatchFetch"]>[1]> & { duplex: "half" } = {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/octet-stream" },
      body,
      duplex: "half",
    };
    const response = await mf.dispatchFetch(`${ORIGIN}/api/uploads`, init);
    assert.strictEqual(response.status, 413);
    await response.text();
  });
});

describe("READ_ONLY fence on workerd", { timeout: 30_000 }, () => {
  it("serves reads and answers 503 to every write until it is lifted", async () => {
    const created = await upload(mf, page("Fence", "<p>before the fence</p>"), "fence.html");
    const id = String(parse(created.text)["draftId"]);
    const on = await call(mf, "/api/admin/read-only", {
      method: "POST",
      body: JSON.stringify({ readOnly: true }),
    });
    assert.strictEqual(on.status, 200);
    await Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.void,
        () =>
          Effect.promise(async () => {
            assert.strictEqual((await call(mf, `/d/${id}`)).status, 200);
            assert.strictEqual((await call(mf, "/api/drafts")).status, 200);
            assert.strictEqual((await call(mf, "/healthz", { token: null })).status, 200);
            const refused = await upload(mf, page("Blocked", "<p>no</p>"), "blocked.html");
            assert.strictEqual(refused.status, 503);
            assert.include(String(parse(refused.text)["error"]).toLowerCase(), "read-only");
            const key = await call(mf, "/api/api-keys", {
              method: "POST",
              body: JSON.stringify({ name: "k" }),
            });
            assert.strictEqual(key.status, 503);
            const patch = await call(mf, `/api/drafts/${id}`, {
              method: "PATCH",
              body: JSON.stringify({ title: "x" }),
            });
            assert.strictEqual(patch.status, 503);
          }),
        () =>
          Effect.promise(async () => {
            const off = await call(mf, "/api/admin/read-only", {
              method: "POST",
              body: JSON.stringify({ readOnly: false }),
            });
            assert.strictEqual(off.status, 200);
          }),
      ),
    );
    assert.strictEqual((await upload(mf, page("After", "<p>after</p>"), "after.html")).status, 201);
  });

  it("stays fenced when the Durable Object restarts, until it is lifted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pressbed-do-"));
    const bindings = { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN };
    const setFence = (target: Miniflare, readOnly: boolean) =>
      call(target, "/api/admin/read-only", {
        method: "POST",
        body: JSON.stringify({ readOnly }),
      });
    const id = await withInstance(
      script,
      bindings,
      async (first) => {
        const created = await upload(first, page("Kept", "<p>kept</p>"), "kept.html");
        assert.strictEqual((await setFence(first, true)).status, 200);
        return String(parse(created.text)["draftId"]);
      },
      dir,
    );
    // A new isolate over the same Durable Object storage; `PRESSBED_READ_ONLY` is not set.
    await withInstance(
      script,
      bindings,
      async (second) => {
        const state = await call(second, "/api/admin/read-only");
        assert.isTrue(parse(state.text)["readOnly"] === true);
        assert.strictEqual((await call(second, `/d/${id}`)).status, 200);
        assert.strictEqual((await upload(second, page("No", "<p>no</p>"), "no.html")).status, 503);
        assert.strictEqual((await setFence(second, false)).status, 200);
        assert.strictEqual(
          (await upload(second, page("Yes", "<p>yes</p>"), "yes.html")).status,
          201,
        );
      },
      dir,
    );
    // The lifted fence persists as well.
    await withInstance(
      script,
      bindings,
      async (third) => {
        const state = await call(third, "/api/admin/read-only");
        assert.isTrue(parse(state.text)["readOnly"] === false);
      },
      dir,
    );
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  it("starts fenced from PRESSBED_READ_ONLY", () =>
    withInstance(
      script,
      { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN, PRESSBED_READ_ONLY: "1" },
      async (fenced) => {
        assert.strictEqual((await call(fenced, "/api/drafts")).status, 200);
        assert.strictEqual((await upload(fenced, page("No", "<p>no</p>"), "no.html")).status, 503);
        const state = await call(fenced, "/api/admin/read-only");
        assert.isTrue(parse(state.text)["readOnly"] === true);
      },
    ));
});

describe("Worker configuration", { timeout: 30_000 }, () => {
  it("answers 503 with the reason when the token is missing", () =>
    withInstance(script, {}, async (bare) => {
      const reply = await call(bare, "/healthz", { token: null });
      assert.strictEqual(reply.status, 503);
      assert.include(reply.text, "PRESSBED_TOKEN");
    }));

  it("answers 503 with both names when PRESSBED_ and TAILPLAN_ disagree", () =>
    withInstance(
      script,
      { PRESSBED_TOKEN: TOKEN, TAILPLAN_TOKEN: "another-token-0123456789" },
      async (clash) => {
        const reply = await call(clash, "/healthz", { token: null });
        assert.strictEqual(reply.status, 503);
        assert.include(reply.text, "PRESSBED_TOKEN");
        assert.include(reply.text, "TAILPLAN_TOKEN");
        assert.notInclude(reply.text, TOKEN);
      },
    ));

  it("trims a padded token and reads a legacy name when it stands alone", () =>
    withInstance(
      script,
      { PRESSBED_TOKEN: `  ${TOKEN}\n`, TAILPLAN_BASE_URL: ORIGIN },
      async (padded) => {
        assert.strictEqual((await call(padded, "/api/drafts")).status, 200);
      },
    ));

  it("treats a blank PRESSBED_TOKEN as unset and falls back to the legacy name", () =>
    withInstance(script, { PRESSBED_TOKEN: "  ", TAILPLAN_TOKEN: TOKEN }, async (blank) => {
      assert.strictEqual((await call(blank, "/api/drafts")).status, 200);
    }));

  it("reports the build id that build.ts baked in", async () => {
    const health = parse((await call(mf, "/healthz", { token: null })).text);
    assert.strictEqual(health["build"], workerBuildId());
    assert.match(String(health["build"]), /^[0-9a-f]{12}(-dirty-[0-9a-f]{6})?$/u);
  });

  it("refuses half an Access setup", () =>
    withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_ACCESS_TEAM: TEAM }, async (half) => {
      const reply = await call(half, "/healthz", { token: null });
      assert.strictEqual(reply.status, 503);
      assert.include(reply.text, "PRESSBED_ACCESS_AUD");
    }));
});

describe("Share card renderer on workerd", { timeout: 30_000 }, () => {
  const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
  const fetchPng = async (target: Miniflare, path: string): Promise<Uint8Array> => {
    const response = await target.dispatchFetch(`${ORIGIN}${path}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get("content-type"), "image/png");
    return new Uint8Array(await response.arrayBuffer());
  };
  const publish = async (target: Miniflare): Promise<string> => {
    const created = await upload(target, page("Roadmap", "<p>Plan</p>"), "roadmap.html", {
      description: "Quarterly plan and 計画 ✨",
    });
    assert.strictEqual(created.status, 201);
    return String(parse(created.text)["draftId"]);
  };
  const card = {
    title: "Roadmap",
    host: "pressbed.example.com",
    subtitle: "Quarterly plan and 計画 ✨",
    versionLabel: "v1",
  };

  it(
    "renders pressbed-v3 PNG bytes identical to Node by default",
    () =>
      withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN }, async (v3) => {
        const id = await publish(v3);
        const bytes = await fetchPng(v3, `/d/${id}/v/1/preview.png`);
        assert.strictEqual(
          sha256(bytes),
          sha256(PreviewPngV3.previewPngV3({ kind: "draft", title: card.title })),
        );
        // A query parameter never picks the renderer.
        const probed = await fetchPng(v3, `/d/${id}/v/1/preview.png?card=classic-v1`);
        assert.strictEqual(sha256(probed), sha256(bytes));
      }),
    120_000,
  );

  it(
    "rolls back to pressbed-v2 bytes with PRESSBED_PREVIEW_RENDERER=pressbed-v2",
    () =>
      withInstance(
        script,
        {
          PRESSBED_TOKEN: TOKEN,
          PRESSBED_BASE_URL: ORIGIN,
          PRESSBED_PREVIEW_RENDERER: "pressbed-v2",
        },
        async (v2) => {
          const id = await publish(v2);
          const bytes = await fetchPng(v2, `/d/${id}/v/1/preview.png`);
          assert.strictEqual(sha256(bytes), sha256(PreviewPngV2.previewPngV2(card)));
        },
      ),
    120_000,
  );

  it(
    "rolls back to classic-v1 bytes with PRESSBED_PREVIEW_RENDERER=classic-v1",
    () =>
      withInstance(
        script,
        {
          PRESSBED_TOKEN: TOKEN,
          PRESSBED_BASE_URL: ORIGIN,
          PRESSBED_PREVIEW_RENDERER: "classic-v1",
        },
        async (classic) => {
          const id = await publish(classic);
          const expected = sha256(PreviewPng.previewPng("Roadmap", "pressbed.example.com"));
          const bytes = await fetchPng(classic, `/d/${id}/v/1/preview.png`);
          assert.strictEqual(sha256(bytes), expected);
          // A query parameter never picks the renderer.
          const probed = await fetchPng(classic, `/d/${id}/v/1/preview.png?card=pressbed-v2`);
          assert.strictEqual(sha256(probed), expected);
        },
      ),
    120_000,
  );

  it("answers 503 for an unknown PRESSBED_PREVIEW_RENDERER", () =>
    withInstance(
      script,
      { PRESSBED_TOKEN: TOKEN, PRESSBED_PREVIEW_RENDERER: "next-v3" },
      async (bad) => {
        const reply = await call(bad, "/healthz", { token: null });
        assert.strictEqual(reply.status, 503);
        assert.include(reply.text, "PRESSBED_PREVIEW_RENDERER");
      },
    ));
});

describe("Cloudflare Access sign-in", { timeout: 30_000 }, () => {
  const key = accessKey("key-one");
  const other = accessKey("key-two");
  let access: Miniflare;
  let certFetches = 0;

  beforeAll(async () => {
    access = await instance(
      script,
      {
        PRESSBED_TOKEN: TOKEN,
        PRESSBED_BASE_URL: ORIGIN,
        PRESSBED_ACCESS_TEAM: TEAM,
        PRESSBED_ACCESS_AUD: AUD,
        PRESSBED_OWNER_LOGIN: "owner@example.com",
        PRESSBED_ALLOWED_LOGINS: "owner@example.com,reader@example.com",
      },
      (request) => {
        if (new URL(request.url).href === `https://${TEAM}/cdn-cgi/access/certs`) {
          certFetches += 1;
          return new Response(key.jwks, { headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    );
  }, 60_000);

  afterAll(async () => {
    await access.dispose();
  });

  const withJwt = (jwt: string) => ({ token: null, headers: { "Cf-Access-Jwt-Assertion": jwt } });

  /** The web sign-in: the page sets a CSRF cookie, then the form posts `method=tailscale`. */
  const signIn = async (
    jwt: string,
  ): Promise<{ readonly status: number; readonly cookie: string }> => {
    const page = await call(access, "/auth/sign-in", withJwt(jwt));
    const csrf = /name="csrf"\s+value="([^"]+)"/u.exec(page.text)?.[1] ?? "";
    const login =
      page.headers
        .getSetCookie()
        .map((value) => value.split(";")[0] ?? "")
        .find((value) => value.startsWith("tailplan_login=")) ?? "";
    const reply = await call(access, "/auth/sign-in", {
      token: null,
      method: "POST",
      headers: {
        "Cf-Access-Jwt-Assertion": jwt,
        "content-type": "application/x-www-form-urlencoded",
        cookie: login,
      },
      body: new URLSearchParams({ csrf, method: "tailscale", next: "/dashboard" }).toString(),
      raw: true,
    });
    const session =
      reply.headers
        .getSetCookie()
        .map((value) => value.split(";")[0] ?? "")
        // An HTTPS Worker at the origin root gets the `__Host-` name.
        .find(
          (value) =>
            value.startsWith("__Host-pressbed_session=") || value.startsWith("pressbed_session="),
        ) ?? "";
    return { status: reply.status, cookie: session };
  };

  it("signs a verified Access user in to a web session", async () => {
    const { status, cookie } = await signIn(accessJwt(key, { email: "owner@example.com" }));
    assert.isBelow(status, 400);
    assert.notStrictEqual(cookie, "");
    assert.isAbove(certFetches, 0);
    const anonymous = await call(access, "/dashboard", { token: null });
    const dashboard = await call(access, "/dashboard", { token: null, headers: { cookie } });
    assert.strictEqual(dashboard.status, 200, dashboard.text.slice(0, 200));
    // Only the signed-in page is the hydrated app with a session CSRF token (the sign-out form
    // sits in the account menu, which opens in the browser).
    assert.include(dashboard.text, 'id="pb-app"');
    assert.match(dashboard.text, /"csrf":"[^"]+"/u);
    assert.notInclude(anonymous.text, 'id="pb-app"');
  });

  it("answers a verified service token without a user session", async () => {
    const reply = await signIn(accessJwt(key, { common_name: "0123abcd.access" }));
    // The service token is not the owner and not on the allow-list.
    assert.strictEqual(reply.cookie, "");
  });

  it("rejects a bad signature, audience, issuer, expiry, algorithm and an unknown key", async () => {
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      accessJwt(other, { email: "owner@example.com" }, { kid: "key-one" }),
      accessJwt(key, { email: "owner@example.com", aud: ["someone-else"] }),
      accessJwt(key, { email: "owner@example.com", iss: "https://evil.cloudflareaccess.com" }),
      accessJwt(key, { email: "owner@example.com", exp: now - 3600, iat: now - 7200 }),
      accessJwt(key, { email: "owner@example.com" }, { alg: "none" }),
      accessJwt(other, { email: "owner@example.com" }),
      "not.a.jwt",
    ];
    for (const jwt of bad) {
      const reply = await signIn(jwt);
      assert.strictEqual(reply.cookie, "", jwt.slice(0, 24));
    }
  });

  it("does not let a verified user outside the allow-list in", async () => {
    const reply = await signIn(accessJwt(key, { email: "stranger@example.com" }));
    assert.strictEqual(reply.cookie, "");
  });

  it("ignores a forged Tailscale header beside Access", async () => {
    const page = await call(access, "/auth/sign-in", {
      token: null,
      headers: { "Tailscale-User-Login": "owner@example.com" },
    });
    assert.notInclude(page.text, "Tailscale");
    const me = await call(access, "/api/me", {
      token: null,
      headers: { "Tailscale-User-Login": "owner@example.com" },
    });
    assert.strictEqual(me.status, 401);
  });

  it("still accepts the API key beside Access", async () => {
    assert.strictEqual((await call(access, "/api/me")).status, 200);
  });
});

// --- the stateful move ----------------------------------------------------------------------------

const onNode = <A, E>(
  dir: string,
  name: string,
  body: (store: Store["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return yield* body(store);
  }).pipe(Effect.provide(storeLayer(join(dir, name))));

const hashes = (snapshot: Snapshot): ReadonlyArray<readonly [string, string]> =>
  snapshot.blobs.map((blob) => [blob.key, blob.sha256] as const);

describe("Node to Durable Object and back", { timeout: 30_000 }, () => {
  it(
    "moves the legacy folder to workerd, takes a write, and returns it to Node with parity",
    () =>
      withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN }, (target) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dir = yield* tempDir;
              // Source: the folder that the retired Python server wrote, plus a multi-page draft.
              copySeed(join(dir, "source"));
              const first = yield* onNode(dir, "source", (store) =>
                Effect.gen(function* () {
                  yield* store.upsert({
                    files: [
                      { path: "index.html", html: page("Site", '<a href="a.html">a</a>') },
                      { path: "a.html", html: page("A", "<p>inner aardvark</p>") },
                    ],
                    baseUrl: BASE,
                  });
                  return yield* exportSnapshot(store, { frozen: true });
                }),
              );
              assert.isTrue(first.blobs.length >= 4);
              const wire = yield* Schema.encodeEffect(SnapshotJson)(first);

              // Move 1: Node -> the Durable Object, over the admin route. The target is clean: even a
              // fence toggle writes an audit row, so the target is fenced after the import.
              const imported = yield* Effect.promise(() =>
                call(target, "/api/admin/snapshot/import", { method: "POST", body: wire }),
              );
              assert.strictEqual(imported.status, 200, imported.text.slice(0, 400));
              const receipt = parse(imported.text);
              assert.isTrue(receipt["ok"] === true, imported.text.slice(0, 600));
              assert.strictEqual(receipt["versionStore"], "table");
              assert.strictEqual(receipt["targetSchemaVersion"], 7);
              const blobs = asRecord(receipt["blobs"]);
              assert.strictEqual(blobs["matched"], first.blobs.length);
              assert.deepStrictEqual(blobs["mismatches"], []);
              const tables = Array.isArray(receipt["tables"]) ? receipt["tables"] : [];
              assert.strictEqual(tables.length, Object.keys(first.manifest.tables).length);
              for (const table of tables) {
                const row = asRecord(table);
                assert.isTrue(row["ok"] === true, JSON.stringify(row));
                assert.strictEqual(row["actual"], first.manifest.tables[String(row["table"])] ?? 0);
              }

              const fence = yield* Effect.promise(() =>
                call(target, "/api/admin/read-only", {
                  method: "POST",
                  body: JSON.stringify({ readOnly: true }),
                }),
              );
              assert.strictEqual(fence.status, 200);
              // The moved data serves from workerd while it is fenced.
              const ready = yield* Effect.promise(() => call(target, "/readyz", { token: null }));
              assert.strictEqual(ready.status, 200);
              const moved = yield* Effect.promise(() => call(target, "/api/drafts"));
              assert.strictEqual(moved.status, 200);
              const blocked = yield* Effect.promise(() =>
                upload(target, page("Blocked", "<p>x</p>"), "blocked.html"),
              );
              assert.strictEqual(blocked.status, 503);

              // A new write on the moved data, then a new version of a moved draft.
              yield* Effect.promise(() =>
                call(target, "/api/admin/read-only", {
                  method: "POST",
                  body: JSON.stringify({ readOnly: false }),
                }),
              );
              const added = yield* Effect.promise(() =>
                upload(target, page("After", "<p>written after the move</p>"), "after.html"),
              );
              assert.strictEqual(added.status, 201, added.text);
              const addedId = String(parse(added.text)["draftId"]);
              const view = yield* Effect.promise(() => call(target, `/d/${addedId}`));
              assert.include(view.text, "written after the move");
              const listed = parse(moved.text);
              const first0 = asRecord(
                Array.isArray(listed["drafts"]) ? listed["drafts"][0] : undefined,
              );
              const movedId = String(first0["draftId"]);
              const bumped = yield* Effect.promise(() =>
                upload(target, page("Bumped", "<p>new version</p>"), "bumped.html", {
                  draftId: movedId,
                }),
              );
              assert.isAtLeast(Number(parse(bumped.text)["versionNumber"]), 2);

              // Move 2: the Durable Object -> a clean Node folder.
              const out = yield* Effect.promise(() => call(target, "/api/admin/snapshot/export"));
              assert.strictEqual(out.status, 200);
              const second = yield* Schema.decodeUnknownEffect(SnapshotJson)(out.text);
              assert.strictEqual(
                second.manifest.tables["drafts"],
                (first.manifest.tables["drafts"] ?? 0) + 1,
              );
              assert.strictEqual(second.blobs.length, first.blobs.length + 2);
              // The blobs that moved out are the blobs that moved in, byte for byte.
              const before = new Map(hashes(first));
              for (const [key, sha] of hashes(second)) {
                if (before.has(key) && !key.startsWith(`drafts/${movedId}/`)) {
                  assert.strictEqual(before.get(key), sha, key);
                }
              }

              yield* onNode(dir, "restored", (store) =>
                Effect.gen(function* () {
                  const restored = yield* importSnapshot(store, second);
                  assert.isTrue(restored.ok);
                  assert.strictEqual(restored.versionStore, "pragma");
                  assert.strictEqual(restored.targetSchemaVersion, 7);
                  assert.deepStrictEqual(restored.blobs.mismatches, []);
                  for (const table of restored.tables) {
                    assert.strictEqual(table.actual, second.manifest.tables[table.table] ?? 0);
                  }
                  yield* store.checkReady;
                  const again = yield* exportSnapshot(store, { frozen: true });
                  assert.deepStrictEqual(hashes(again), hashes(second));
                  assert.deepStrictEqual(again.manifest, second.manifest);
                  assert.isTrue((yield* verifyParity(store, second.manifest)).ok);
                }),
              );
              const raw = new DatabaseSync(join(dir, "restored", "pressbed.db"), {
                readOnly: true,
              });
              const version = raw.prepare("PRAGMA user_version").get();
              raw.close();
              assert.strictEqual(Object.values(version ?? {})[0], 7);
              for (const blob of second.blobs) {
                const file = join(dir, "restored", ...blob.key.split("/"));
                assert.isTrue(existsSync(file), blob.key);
                assert.strictEqual(
                  createHash("sha256").update(readFileSync(file)).digest("hex"),
                  blob.sha256,
                );
              }
            }),
          ),
        ),
      ),
    120_000,
  );

  it("refuses to import into a Durable Object that already has data", () =>
    withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN }, async (busy) => {
      await upload(busy, page("Busy", "<p>busy</p>"), "busy.html");
      const exported = await call(busy, "/api/admin/snapshot/export");
      const again = await call(busy, "/api/admin/snapshot/import", {
        method: "POST",
        body: exported.text,
      });
      assert.strictEqual(again.status, 409, again.text.slice(0, 300));
    }));
});

// --- file drafts -------------------------------------------------------------------------------------

interface Binary {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

const fetchBytes = async (
  worker: Miniflare,
  path: string,
  options: {
    readonly method?: string;
    readonly bytes?: Uint8Array;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<Binary> => {
  const response = await worker.dispatchFetch(`${ORIGIN}${path}`, {
    method: options.method ?? "GET",
    redirect: "manual",
    headers: { authorization: `Bearer ${TOKEN}`, ...options.headers },
    ...(options.bytes === undefined ? {} : { body: options.bytes }),
  });
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
};

const shaOf = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);
const textOf = (data: Uint8Array): string => new TextDecoder().decode(data);

/** A file that is far larger than one chunk, with bytes that differ from place to place. */
const MEDIA = Uint8Array.from({ length: 300_000 }, (_, index) => (index * 31 + 7) % 251);

describe("file drafts on the Durable Object", { timeout: 30_000 }, () => {
  it(
    "streams a blob in, serves 206 Range replies, and moves to Node and back byte for byte",
    () =>
      withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN }, (source) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const sha = shaOf(MEDIA);
              const put = yield* Effect.promise(() =>
                fetchBytes(source, `/api/blobs/${sha}`, {
                  method: "PUT",
                  bytes: MEDIA,
                  headers: { "content-type": "video/mp4" },
                }),
              );
              assert.strictEqual(put.status, 200, textOf(put.bytes));
              const committed = yield* Effect.promise(() =>
                call(source, "/api/files", {
                  method: "POST",
                  body: JSON.stringify({
                    sha256: sha,
                    filename: "clip.mp4",
                    mimeType: "video/mp4",
                  }),
                }),
              );
              assert.strictEqual(committed.status, 201, committed.text);
              const id = String(asRecord(parse(committed.text)["draft"])["draftId"]);

              const whole = yield* Effect.promise(() => fetchBytes(source, `/f/${id}`));
              assert.strictEqual(whole.status, 200);
              assert.isTrue(sameBytes(whole.bytes, MEDIA));
              assert.strictEqual(whole.headers["content-length"], String(MEDIA.length));
              assert.strictEqual(whole.headers["accept-ranges"], "bytes");
              const slice = yield* Effect.promise(() =>
                fetchBytes(source, `/f/${id}`, { headers: { range: "bytes=1000-1999" } }),
              );
              assert.strictEqual(slice.status, 206);
              assert.strictEqual(slice.headers["content-range"], `bytes 1000-1999/${MEDIA.length}`);
              assert.strictEqual(slice.headers["content-length"], "1000");
              assert.isTrue(sameBytes(slice.bytes, MEDIA.subarray(1000, 2000)));
              const tail = yield* Effect.promise(() =>
                fetchBytes(source, `/f/${id}`, { headers: { range: "bytes=-100" } }),
              );
              assert.strictEqual(tail.status, 206);
              assert.isTrue(sameBytes(tail.bytes, MEDIA.subarray(MEDIA.length - 100)));
              const past = yield* Effect.promise(() =>
                fetchBytes(source, `/f/${id}`, { headers: { range: `bytes=${MEDIA.length}-` } }),
              );
              assert.strictEqual(past.status, 416);
              const head = yield* Effect.promise(() =>
                fetchBytes(source, `/f/${id}`, { method: "HEAD" }),
              );
              assert.strictEqual(head.status, 200);
              assert.strictEqual(head.headers["content-length"], String(MEDIA.length));
              assert.strictEqual(head.bytes.length, 0);

              // Out: the snapshot names the blob, and the admin route streams its bytes.
              const exported = yield* Effect.promise(() =>
                call(source, "/api/admin/snapshot/export"),
              );
              assert.strictEqual(exported.status, 200);
              const snapshot = yield* Schema.decodeUnknownEffect(SnapshotJson)(exported.text);
              assert.deepStrictEqual(
                snapshot.contentBlobs.map((blob) => blob.sha256),
                [sha],
              );
              const fetched = yield* Effect.promise(() =>
                fetchBytes(source, `/api/admin/snapshot/blobs/${sha}`),
              );
              assert.strictEqual(fetched.status, 200);
              assert.isTrue(sameBytes(fetched.bytes, MEDIA));

              // To Node: the bytes first, then the snapshot.
              const dir = yield* tempDir;
              yield* onNode(dir, "node", (store) =>
                Effect.gen(function* () {
                  const stored = yield* store.blobs.putContent(new Blob([fetched.bytes]).stream(), {
                    maxBytes: 1_000_000,
                    expectedSha256: sha,
                  });
                  assert.strictEqual(stored.sha256, sha);
                  const receipt = yield* importSnapshot(store, snapshot);
                  assert.isTrue(receipt.ok, JSON.stringify(receipt));
                  const again = yield* exportSnapshot(store, { frozen: true });
                  assert.deepStrictEqual(again.contentBlobs, snapshot.contentBlobs);
                  assert.deepStrictEqual(again.manifest, snapshot.manifest);
                }),
              );

              // Back to a clean Durable Object, in the same order.
              yield* Effect.promise(() =>
                withInstance(
                  script,
                  { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN },
                  async (target) => {
                    const refused = await call(target, "/api/admin/snapshot/import", {
                      method: "POST",
                      body: exported.text,
                    });
                    assert.strictEqual(refused.status, 409, refused.text.slice(0, 300));
                    const stored = await fetchBytes(target, `/api/admin/snapshot/blobs/${sha}`, {
                      method: "PUT",
                      bytes: fetched.bytes,
                    });
                    assert.strictEqual(stored.status, 200, textOf(stored.bytes));
                    const imported = await call(target, "/api/admin/snapshot/import", {
                      method: "POST",
                      body: exported.text,
                    });
                    assert.strictEqual(imported.status, 200, imported.text.slice(0, 400));
                    const range = await fetchBytes(target, `/f/${id}`, {
                      headers: { range: "bytes=299000-" },
                    });
                    assert.strictEqual(range.status, 206);
                    assert.isTrue(sameBytes(range.bytes, MEDIA.subarray(299_000)));
                  },
                ),
              );
            }),
          ),
        ),
      ),
    120_000,
  );

  it("refuses a streamed blob whose bytes do not match the hash", () =>
    withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN }, async (worker) => {
      const wrong = await fetchBytes(worker, `/api/blobs/${shaOf(MEDIA)}`, {
        method: "PUT",
        bytes: MEDIA.subarray(0, 100),
        headers: { "content-type": "image/png" },
      });
      assert.strictEqual(wrong.status, 400, textOf(wrong.bytes));
    }));

  it("streams a worker derivative in, instead of answering 501", () =>
    withInstance(script, { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN }, async (worker) => {
      const image = Uint8Array.from({ length: 2_000 }, (_, index) => (index * 13 + 5) % 251);
      const stored = await fetchBytes(worker, `/api/blobs/${shaOf(image)}`, {
        method: "PUT",
        bytes: image,
        headers: { "content-type": "image/png" },
      });
      assert.strictEqual(stored.status, 200, textOf(stored.bytes));
      const committed = await call(worker, "/api/files", {
        method: "POST",
        body: JSON.stringify({ sha256: shaOf(image), filename: "pic.png", mimeType: "image/png" }),
      });
      assert.strictEqual(committed.status, 201, committed.text);
      const id = String(asRecord(parse(committed.text)["draft"])["draftId"]);
      const made = await call(worker, "/api/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: "cf-worker", scope: "worker" }),
      });
      assert.strictEqual(made.status, 201, made.text);
      const key = String(parse(made.text)["token"]);
      const asWorker = { token: key } as const;

      // The probe runs first; the thumb job is the one that makes a derivative.
      let thumbJob: string | undefined;
      for (let round = 0; round < 5 && thumbJob === undefined; round += 1) {
        const claimed = await call(worker, "/api/ingest/claim", {
          ...asWorker,
          method: "POST",
          body: JSON.stringify({ workerId: "cf", limit: 1 }),
        });
        assert.strictEqual(claimed.status, 200, claimed.text);
        const jobs = parse(claimed.text)["jobs"];
        const job = asRecord(Array.isArray(jobs) ? jobs[0] : undefined);
        if (job["step"] === "thumb") {
          thumbJob = String(job["jobId"]);
        } else {
          const finished = await call(worker, "/api/ingest/complete", {
            ...asWorker,
            method: "POST",
            body: JSON.stringify({ jobId: job["jobId"], workerId: "cf", status: "done" }),
          });
          assert.strictEqual(finished.status, 200, finished.text);
        }
      }
      assert.isDefined(thumbJob, "the thumb job was never claimed");

      const thumb = Uint8Array.from({ length: 300 }, (_, index) => (index * 7 + 1) % 251);
      const put = await fetchBytes(worker, `/api/ingest/derivatives/${id}/thumb`, {
        method: "PUT",
        bytes: thumb,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "image/png",
          "x-pressbed-job": thumbJob ?? "",
          "x-pressbed-worker": "cf",
        },
      });
      assert.strictEqual(put.status, 200, textOf(put.bytes));
      const served = await fetchBytes(worker, `/f/${id}/derivatives/thumb`);
      assert.strictEqual(served.status, 200);
      assert.isTrue(sameBytes(served.bytes, thumb));
    }));
});
