import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchDraftSources,
  normalizeServer,
  parseDraftRef,
  pathKind,
  readLocalSources,
} from "../src/sources.ts";

const temp = (): string => mkdtempSync(join(tmpdir(), "pb-sources-"));

const server = new URL("https://pressbed.example.test");

const clientFor = (
  handler: (request: HttpClientRequest.HttpClientRequest, url: URL) => Response,
) => {
  const seen: Array<{ url: string; auth: string | undefined }> = [];
  const client = HttpClient.make((request, url) => {
    seen.push({ url: url.href, auth: request.headers["authorization"] });
    return Effect.succeed(HttpClientResponse.fromWeb(request, handler(request, url)));
  });
  return { client, seen };
};

describe("sources", () => {
  it.effect("reads a file, and a folder without dotfiles, symlinks or other types", () =>
    Effect.gen(function* () {
      const dir = temp();
      writeFileSync(join(dir, "index.html"), "<p>a</p>");
      writeFileSync(join(dir, "notes.md"), "# b");
      writeFileSync(join(dir, "image.png"), "x");
      writeFileSync(join(dir, ".hidden.md"), "# no");
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "more.txt"), "c");
      mkdirSync(join(dir, "node_modules"));
      writeFileSync(join(dir, "node_modules", "skip.md"), "# no");
      const outside = temp();
      writeFileSync(join(outside, "secret.md"), "# secret");
      symlinkSync(join(outside, "secret.md"), join(dir, "link.md"));

      const pages = yield* readLocalSources(dir);
      expect(pages.map((page) => page.path)).toEqual(["index.html", "notes.md", "sub/more.txt"]);
      const single = yield* readLocalSources(join(dir, "notes.md"));
      expect(single).toEqual([{ path: "notes.md", content: "# b" }]);
      expect(yield* pathKind(dir)).toBe("directory");
      expect(yield* pathKind(join(dir, "notes.md"))).toBe("file");
      expect(yield* pathKind(join(dir, "nope"))).toBe("none");
    }),
  );

  it.effect("fails for a missing path, an empty folder and a file of another type", () =>
    Effect.gen(function* () {
      const dir = temp();
      writeFileSync(join(dir, "image.png"), "x");
      expect((yield* Effect.flip(readLocalSources(join(dir, "nope")))).message).toContain(
        "not a file",
      );
      expect((yield* Effect.flip(readLocalSources(dir))).message).toContain("no .html");
      expect((yield* Effect.flip(readLocalSources(join(dir, "image.png")))).message).toContain(
        "must be an",
      );
    }),
  );

  it.effect("accepts https, and plain http only for a loopback host", () =>
    Effect.gen(function* () {
      expect((yield* normalizeServer("https://pressbed.example.test/")).host).toBe(
        "pressbed.example.test",
      );
      expect((yield* normalizeServer("http://127.0.0.1:8787")).port).toBe("8787");
      expect(
        (yield* Effect.flip(normalizeServer("http://pressbed.example.test"))).message,
      ).toContain("HTTPS");
      expect(
        (yield* Effect.flip(normalizeServer("https://u:p@pressbed.example.test"))).message,
      ).toContain("login");
      expect((yield* Effect.flip(normalizeServer("nope"))).message).toContain("not valid");
    }),
  );

  it.effect("parses a draft id, a slug and a link on the same server only", () =>
    Effect.gen(function* () {
      expect(yield* parseDraftRef("  AbC-123 ", server)).toBe("abc-123");
      expect(yield* parseDraftRef("https://pressbed.example.test/d/My-Slug/extra", server)).toBe(
        "my-slug",
      );
      expect(
        (yield* Effect.flip(parseDraftRef("https://other.example.test/d/x", server))).message,
      ).toContain("not on");
      expect(
        (yield* Effect.flip(parseDraftRef("https://pressbed.example.test/x/y", server))).message,
      ).toContain("not a Pressbed draft link");
      expect((yield* Effect.flip(parseDraftRef("../etc", server))).message).toContain("not valid");
      const prefixed = new URL("https://pressbed.example.test/app");
      expect(yield* parseDraftRef("https://pressbed.example.test/app/d/zed", prefixed)).toBe("zed");
    }),
  );

  it.effect("fetches the pages with a bearer key, to the named server only", () =>
    Effect.gen(function* () {
      const { client, seen } = clientFor(
        () =>
          new Response(
            JSON.stringify({ draftId: "abc", pages: [{ path: "index.html", html: "<p>x</p>" }] }),
            { status: 200 },
          ),
      );
      const pages = yield* fetchDraftSources("abc", {
        server: "https://pressbed.example.test",
        apiKey: " key ",
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(pages).toEqual([{ path: "index.html", content: "<p>x</p>" }]);
      expect(seen).toEqual([
        { url: "https://pressbed.example.test/api/drafts/abc/source", auth: "Bearer key" },
      ]);
    }),
  );

  it.effect("fails closed on a refusal, a missing draft, a bad shape or a missing key", () =>
    Effect.gen(function* () {
      const run = (status: number, body: string, apiKey = "k") =>
        Effect.flip(
          fetchDraftSources("abc", { server: "https://pressbed.example.test", apiKey }).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              clientFor(() => new Response(body, { status })).client,
            ),
          ),
        );
      expect((yield* run(401, "{}")).message).toContain("refused the API key");
      expect((yield* run(403, "{}")).message).toContain("refused the API key");
      expect((yield* run(404, "{}")).message).toContain("no such draft");
      expect((yield* run(500, "{}")).message).toContain("status 500");
      expect((yield* run(200, '{"pages":"x"}')).message).toContain("unexpected shape");
      expect((yield* run(200, '{"pages":[]}')).message).toContain("no pages");
      expect((yield* run(200, "{}", "  ")).message).toContain("No Pressbed API key");
    }),
  );

  it.effect("sends no request when the link is on another server", () =>
    Effect.gen(function* () {
      const { client, seen } = clientFor(() => new Response("{}", { status: 200 }));
      const failure = yield* Effect.flip(
        fetchDraftSources("https://evil.example.test/d/abc", {
          server: "https://pressbed.example.test",
          apiKey: "k",
        }).pipe(Effect.provideService(HttpClient.HttpClient, client)),
      );
      expect(failure.message).toContain("not on the configured");
      expect(seen).toEqual([]);
    }),
  );
});
