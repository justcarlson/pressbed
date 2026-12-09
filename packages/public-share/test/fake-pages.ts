import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";

const decoder = new TextDecoder();

/** A stateful fake of the Pages control plane and the live hosts. */
export class FakePages {
  readonly projects = new Set<string>(["proj"]);
  readonly sites = new Map<string, Map<string, Uint8Array>>();
  readonly blobs = new Map<string, Uint8Array>();
  readonly deleted = new Set<string>();
  readonly refuseDelete = new Set<string>();
  edge: Map<string, Uint8Array> | undefined;
  /** The `_headers` file of the latest deployment. It is a form file, not part of the manifest. */
  headersFile: Blob | undefined;
  /** When true, the live hosts keep serving the old site. */
  warm = false;
  failDeployments = false;
  /** When true, a deployment is created on the server but reading its stage answers 500. */
  failPolling = false;
  /** When true, listing the deployments answers 500. */
  failListing = false;
  posts = 0;
  deletes: string[] = [];

  client = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url: URL) =>
    Effect.sync(() => {
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(
            typeof body === "string" || body instanceof Uint8Array
              ? (body as BodyInit)
              : JSON.stringify(body),
            { status },
          ),
        );
      const ok = (result: unknown) => reply(200, { success: true, errors: [], result });
      const failure = (status: number, code: number) =>
        reply(status, { success: false, errors: [{ code, message: "x" }] });
      const path = url.pathname;
      const body = request.body;

      if (url.host !== "api.test") return this.serve(url, reply);
      if (this.failDeployments) return failure(500, 1);
      if (request.method === "POST" && path.endsWith("/pages/projects")) {
        const payload = Reflect.apply(JSON.parse, JSON, [
          decoder.decode((body as { body: Uint8Array }).body),
        ]) as { name: string; production_branch?: string };
        this.projects.add(payload.name);
        return ok({
          name: payload.name,
          subdomain: `${payload.name}.pages.dev`,
          production_branch: payload.production_branch ?? "main",
        });
      }
      const projectMatch = /\/pages\/projects\/([^/]+)$/u.exec(path);
      if (request.method === "GET" && projectMatch?.[1] !== undefined) {
        if (!this.projects.has(projectMatch[1])) return failure(404, 8000007);
        return ok({
          production_branch: "main",
          canonical_deployment: this.sites.size === 0 ? null : { id: `dep-${this.sites.size}` },
        });
      }
      if (request.method === "GET" && path.endsWith("/deployments") && this.failListing)
        return failure(500, 1);
      if (request.method === "GET" && path.endsWith("/deployments")) {
        // Cloudflare Pages caps per_page at 25 and answers HTTP 400 (8000024) above that.
        const perPage = Number(url.searchParams.get("per_page") ?? "10");
        if (!Number.isInteger(perPage) || perPage < 1 || perPage > 25)
          return reply(400, {
            success: false,
            errors: [{ code: 8000024, message: "Invalid list options provided." }],
          });
        const page = Number(url.searchParams.get("page") ?? "1");
        const live = [...this.sites.keys()].filter((id) => !this.deleted.has(id));
        return ok(live.slice((page - 1) * perPage, page * perPage).map((id) => ({ id })));
      }
      if (path.endsWith("/upload-token")) return ok({ jwt: "jwt" });
      if (path.endsWith("/assets/check-missing"))
        return ok(
          (
            Reflect.apply(JSON.parse, JSON, [
              decoder.decode((body as { body: Uint8Array }).body),
            ]) as { hashes: string[] }
          ).hashes,
        );
      if (path.endsWith("/assets/upload")) {
        for (const item of Reflect.apply(JSON.parse, JSON, [
          decoder.decode((body as { body: Uint8Array }).body),
        ]) as Array<{ key: string; value: string }>) {
          this.blobs.set(item.key, Uint8Array.from(Buffer.from(item.value, "base64")));
        }
        return ok(null);
      }
      if (path.endsWith("/assets/upsert-hashes")) return ok(null);
      if (request.method === "POST" && path.endsWith("/deployments")) {
        this.posts += 1;
        const form = (body as { formData: FormData }).formData;
        const manifest = Reflect.apply(JSON.parse, JSON, [String(form.get("manifest"))]) as Record<
          string,
          string
        >;
        const site = new Map<string, Uint8Array>();
        for (const [name, key] of Object.entries(manifest))
          site.set(name.slice(1), this.blobs.get(key) ?? new Uint8Array());
        const sent = form.get("_headers");
        if (typeof sent !== "string" && sent !== null) this.headersFile = sent;
        const id = `dep-${this.sites.size + 1}`;
        this.sites.set(id, site);
        if (!this.warm) this.edge = site;
        return ok({ id, url: `https://${id}.proj.pages.dev` });
      }
      const match = /\/deployments\/([^/]+)$/u.exec(path);
      if (request.method === "GET" && match?.[1] !== undefined && this.failPolling)
        return failure(500, 1);
      if (request.method === "GET" && match?.[1] !== undefined)
        return ok({
          id: match[1],
          url: "https://x",
          file_count: 9,
          latest_stage: { name: "deploy", status: "success" },
        });
      if (request.method === "DELETE" && match?.[1] !== undefined) {
        this.deletes.push(match[1]);
        if (this.refuseDelete.has(match[1])) return failure(400, 8000034);
        if (this.deleted.has(match[1])) return failure(404, 8000009);
        this.deleted.add(match[1]);
        return ok(null);
      }
      return failure(404, 1);
    }),
  );

  private serve(
    url: URL,
    reply: (status: number, body: unknown) => HttpClientResponse.HttpClientResponse,
  ) {
    const clean = url.pathname.replace(/\/$/u, "");
    const candidates = [
      url.pathname.slice(1),
      `${clean.slice(1)}.html`,
      `${clean.slice(1)}/index.html`,
    ];
    for (const candidate of candidates) {
      const bytes = this.edge?.get(candidate);
      if (bytes !== undefined) return reply(200, bytes);
    }
    return reply(404, "not found");
  }

  /** The file at a path in the most recent deployment. */
  latest(path: string): string | undefined {
    const site = this.sites.get(`dep-${this.sites.size}`);
    const bytes = site?.get(path);
    return bytes === undefined ? undefined : decoder.decode(bytes);
  }
}
