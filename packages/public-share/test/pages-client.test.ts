import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import {
  ERR_ACTIVE_PRODUCTION,
  ERR_NOT_FOUND,
  assetKey,
  bundleOf,
  deleteDeployment,
  deploy,
  deploymentGone,
  extensionOf,
  isSpecialPath,
  tombstoneServed,
} from "../src/pages-client.ts";
import type { PagesTarget } from "../src/pages-client.ts";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly auth: string | undefined;
  readonly json: unknown;
  readonly form: FormData | undefined;
}

type Responder = (
  call: Call,
  count: number,
) => { readonly status?: number; readonly body: unknown } | undefined;

const decoder = new TextDecoder();

/** A fake HttpClient. Every request goes to `respond` and into `calls`. */
const mock = (respond: Responder) => {
  const calls: Call[] = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url: URL) =>
    Effect.sync(() => {
      const body = request.body;
      const form = Predicate.isTagged(body, "FormData") ? body.formData : undefined;
      const json = Predicate.isTagged(body, "Uint8Array")
        ? Reflect.apply(JSON.parse, JSON, [decoder.decode(body.body)])
        : undefined;
      const call: Call = {
        method: request.method,
        path: url.pathname,
        query: url.search,
        auth: request.headers["authorization"],
        json,
        form,
      };
      calls.push(call);
      const answer = respond(call, calls.length) ?? {
        status: 500,
        body: { success: false, errors: [{ code: 1 }] },
      };
      return HttpClientResponse.fromWeb(
        request,
        new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), {
          status: answer.status ?? 200,
        }),
      );
    }),
  );
  return { client, calls };
};

const ok = (result: unknown) => ({ body: { success: true, errors: [], result } });
const fail = (status: number, code: number) => ({
  status,
  body: { success: false, errors: [{ code, message: "x" }] },
});

const target: PagesTarget = {
  apiBase: "https://api.test/client/v4",
  accountId: "acct",
  project: "proj",
  token: "api-token",
};

const files = new Map<string, string | Uint8Array>([
  ["_headers", "/*\n  X-Robots-Tag: noindex\n"],
  ["_redirects", "/a /b 302\n"],
  ["index.html", "<p>home</p>"],
  ["s/abc.html", "<p>shell</p>"],
  ["assets/x.png", Uint8Array.from([1, 2, 3])],
]);

/** The happy-path responder for a full deploy. `missing` lists the hashes the CDN lacks. */
const deployResponder =
  (
    stages: ReadonlyArray<Record<string, unknown>>,
    missingOf: (hashes: ReadonlyArray<string>) => ReadonlyArray<string>,
  ): Responder =>
  (call) => {
    if (call.method === "GET" && call.path.endsWith("/pages/projects/proj"))
      return ok({ production_branch: "trunk" });
    if (call.path.endsWith("/upload-token")) return ok({ jwt: "upload-jwt" });
    if (call.path.endsWith("/assets/check-missing")) {
      const hashes = (call.json as { hashes: string[] }).hashes;
      return ok(missingOf(hashes));
    }
    if (call.path.endsWith("/assets/upload") || call.path.endsWith("/assets/upsert-hashes"))
      return ok(null);
    if (call.method === "POST" && call.path.endsWith("/deployments"))
      return ok({ id: "dep-1", url: "https://dep-1.proj.pages.dev" });
    if (call.method === "GET" && call.path.endsWith("/deployments/dep-1")) {
      const stage = stages[Math.min(polls.n++, stages.length - 1)];
      return ok({ id: "dep-1", url: "https://dep-1.proj.pages.dev", file_count: 4, ...stage });
    }
    return undefined;
  };
const polls = { n: 0 };

describe("pages client", () => {
  it("keys files the way the Pages CDN does", () => {
    expect(extensionOf("a/b/index.html")).toBe("html");
    expect(extensionOf("README")).toBe("");
    expect(extensionOf(".hidden")).toBe("");
    // Independent vector: the reference BLAKE3 (PyPI `blake3`, which also returns the official
    // empty-input digest af1349b9...3262) of "aGVsbG8=html" is
    // a2b82584e50075886b08927390f2f573607ceb153d42f92fc41c056339fa21c3. The key is its first 32 hex.
    expect(assetKey("/index.html", "hello")).toBe("a2b82584e50075886b08927390f2f573");
    expect(assetKey("/index.html", new TextEncoder().encode("hello"))).toBe(
      "a2b82584e50075886b08927390f2f573",
    );
    expect(assetKey("x.png", Uint8Array.from([1, 2, 3]))).toHaveLength(32);
  });

  it("keeps special files out of the asset manifest and holds _headers apart", () => {
    for (const path of ["_headers", "_redirects", "_worker.js", "_routes.json", "functions/a.js"]) {
      expect(isSpecialPath(path)).toBe(true);
    }
    expect(isSpecialPath("p/_headers")).toBe(false);
    const bundle = bundleOf(files);
    expect(Object.keys(bundle.manifest).sort()).toEqual([
      "/assets/x.png",
      "/index.html",
      "/s/abc.html",
    ]);
    expect(bundle.assets.map((asset) => asset.path)).not.toContain("_headers");
    expect(bundle.headers).toBe("/*\n  X-Robots-Tag: noindex\n");
    expect(bundle.assets.find((asset) => asset.path === "assets/x.png")?.contentType).toBe(
      "image/png",
    );
  });

  it.live(
    "runs all five Direct Upload calls and the deployment, with production_branch and _headers as a form field",
    () =>
      Effect.gen(function* () {
        polls.n = 0;
        const { client, calls } = mock(
          deployResponder(
            [
              { latest_stage: { name: "build", status: "active" } },
              { latest_stage: { name: "deploy", status: "success" } },
            ],
            (hashes) => hashes.slice(0, 2),
          ),
        );
        const result = yield* deploy(target, files, { pollMs: 1 }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(result).toEqual({ id: "dep-1", url: "https://dep-1.proj.pages.dev" });

        const strip = (path: string): string =>
          path.replace("/client/v4", "").replace("/accounts/acct/pages/projects/proj", "") ||
          "/project";
        const jsonOf = <T>(index: number): T => calls[index]?.json as T;
        const order = calls.map((call) => `${call.method} ${strip(call.path)}`);
        expect(order.slice(0, 6)).toEqual([
          "GET /project",
          "GET /upload-token",
          "POST /pages/assets/check-missing",
          "POST /pages/assets/upload",
          "POST /pages/assets/upsert-hashes",
          "POST /deployments",
        ]);
        expect(order.slice(6)).toEqual(["GET /deployments/dep-1", "GET /deployments/dep-1"]);

        // The account endpoints use the API token. The asset endpoints use the short upload JWT.
        expect(calls[0]?.auth).toBe("Bearer api-token");
        expect(calls[2]?.auth).toBe("Bearer upload-jwt");
        expect(calls[3]?.auth).toBe("Bearer upload-jwt");
        expect(calls[4]?.auth).toBe("Bearer upload-jwt");
        expect(calls[5]?.auth).toBe("Bearer api-token");

        const bundle = bundleOf(files);
        const allKeys = [...new Set(bundle.assets.map((asset) => asset.key))];
        expect(jsonOf<{ hashes: string[] }>(2).hashes).toEqual(allKeys);
        // Only the hashes the CDN lacked are uploaded; every hash is upserted.
        const uploaded = jsonOf<
          Array<{ key: string; base64: boolean; metadata: { contentType: string } }>
        >(3).map((item) => item.key);
        expect(uploaded).toEqual(allKeys.slice(0, 2));
        expect(jsonOf<Array<{ base64: boolean }>>(3).every((item) => item.base64)).toBe(true);
        expect(jsonOf<{ hashes: string[] }>(4).hashes).toEqual(allKeys);

        const form = calls[5]?.form;
        expect(form?.get("branch")).toBe("trunk");
        const manifest = Reflect.apply(JSON.parse, JSON, [String(form?.get("manifest"))]) as Record<
          string,
          string
        >;
        expect(Object.keys(manifest).sort()).toEqual([
          "/assets/x.png",
          "/index.html",
          "/s/abc.html",
        ]);
        expect(Object.keys(manifest)).not.toContain("/_headers");
        expect(Object.keys(manifest)).not.toContain("/_redirects");
        const headerPart = form?.get("_headers");
        expect(headerPart).toBeInstanceOf(Blob);
        expect(yield* Effect.promise(() => (headerPart as Blob).text())).toBe(
          "/*\n  X-Robots-Tag: noindex\n",
        );
        expect([...(form?.keys() ?? [])].sort()).toEqual(["_headers", "branch", "manifest"]);
      }),
  );

  it.live("sends no upload call when the CDN has everything", () =>
    Effect.gen(function* () {
      polls.n = 0;
      const { client, calls } = mock(
        deployResponder([{ latest_stage: { name: "deploy", status: "success" } }], () => []),
      );
      yield* deploy(target, files, { pollMs: 1 }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(calls.some((call) => call.path.endsWith("/assets/upload"))).toBe(false);
      expect(calls.some((call) => call.path.endsWith("/assets/upsert-hashes"))).toBe(true);
    }),
  );

  it.live("fails on a failed stage, an empty deployment, a timeout and a rejected call", () =>
    Effect.gen(function* () {
      polls.n = 0;
      const failing = mock(
        deployResponder([{ latest_stage: { name: "deploy", status: "failure" } }], () => []),
      );
      const stage = yield* Effect.flip(
        deploy(target, files, { pollMs: 1 }).pipe(
          Effect.provideService(HttpClient.HttpClient, failing.client),
        ),
      );
      expect(stage.message).toContain("deploy stage failed");

      polls.n = 0;
      const slow = mock(
        deployResponder([{ latest_stage: { name: "build", status: "active" } }], () => []),
      );
      const late = yield* Effect.flip(
        deploy(target, files, { pollMs: 1, maxPolls: 3 }).pipe(
          Effect.provideService(HttpClient.HttpClient, slow.client),
        ),
      );
      expect(late.message).toContain("did not finish");

      const denied = mock(() => fail(403, 10000));
      const forbidden = yield* Effect.flip(
        deploy(target, files).pipe(Effect.provideService(HttpClient.HttpClient, denied.client)),
      );
      expect(forbidden.status).toBe(403);
      expect(forbidden.code).toBe(10000);
      expect(denied.calls).toHaveLength(1);

      const empty = yield* Effect.flip(
        deploy(target, new Map([["_headers", "x"]])).pipe(
          Effect.provideService(HttpClient.HttpClient, denied.client),
        ),
      );
      expect(empty.message).toContain("nothing to deploy");
    }),
  );

  it.effect("deletes with force=true and tolerates 8000034 and 8000009", () =>
    Effect.gen(function* () {
      const answers = [
        ok(null),
        fail(400, ERR_ACTIVE_PRODUCTION),
        fail(404, ERR_NOT_FOUND),
        fail(400, 8000011),
      ];
      const { client, calls } = mock((_call, count) => answers[count - 1]);
      const run = (id: string) =>
        deleteDeployment(target, id).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(yield* run("a")).toBe("deleted");
      expect(yield* run("b")).toBe("active-production");
      expect(yield* run("c")).toBe("already-gone");
      const other = yield* Effect.flip(run("d"));
      expect(other.code).toBe(8000011);
      expect(calls.map((call) => `${call.method} ${call.query}`)).toEqual(
        Array(4).fill("DELETE ?force=true"),
      );
      expect(calls.map((call) => call.path.split("/").pop())).toEqual(["a", "b", "c", "d"]);
    }),
  );

  it.effect("checks deletion on the control plane, not on a warm pages.dev preview", () =>
    Effect.gen(function* () {
      const gone = mock(() => fail(404, ERR_NOT_FOUND));
      const live = mock(() => ok({ id: "dep-1" }));
      const check = (client: HttpClient.HttpClient) =>
        deploymentGone(target, "dep-1").pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(yield* check(gone.client)).toBe(true);
      expect(yield* check(live.client)).toBe(false);
      // The check is one GET to the API. It never touches a preview host.
      expect(gone.calls).toHaveLength(1);
      expect(gone.calls[0]?.path).toBe(
        "/client/v4/accounts/acct/pages/projects/proj/deployments/dep-1",
      );

      // A 200 from a warm preview is not a reason to redeploy: the caller reads control-plane truth.
      const warm = mock((call) =>
        call.path.includes("/pages/projects/")
          ? fail(404, ERR_NOT_FOUND)
          : { body: "stale preview bytes" },
      );
      expect(yield* check(warm.client)).toBe(true);
    }),
  );

  it.effect("compares the served bytes to the inert tombstone", () =>
    Effect.gen(function* () {
      const same = mock(() => ({ body: "revoked\n" }));
      const other = mock(() => ({ body: "live secret" }));
      const run = (client: HttpClient.HttpClient) =>
        tombstoneServed("https://share.test/p/x/index.html", "revoked\n").pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
      expect(yield* run(same.client)).toBe(true);
      expect(yield* run(other.client)).toBe(false);
      expect(same.calls[0]?.query).toBe("");
    }),
  );
});
