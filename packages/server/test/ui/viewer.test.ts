// @vitest-environment happy-dom
/** The `/f/<ref>` viewer: what it draws for each kind of file, and what a person can do in it. */
import { assert, layer } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { isZipFile } from "@pressbed/core/archive";
import { Browser, type DetailedJson } from "../../src/ui/browser.ts";
import type { AppProps, ViewerData } from "../../src/ui/model.ts";
import { viewerProps } from "../../src/ui/session.ts";
import { chrome, makeCalls, recordingBrowser, type RecordingBrowserOptions } from "./support.ts";

const base: ViewerData = {
  draftId: "d1",
  ref: "clip",
  title: "Demo clip",
  description: "",
  kind: "media",
  mimeType: "video/mp4",
  archive: false,
  sizeBytes: 5_242_880,
  sha256: "a".repeat(64),
  tags: ["demo"],
  updatedAt: "2026-12-05T08:00:00Z",
  provenance: "agent@host.example.com",
  repo: "",
  pageUrl: "https://pressbed.example.com/f/clip",
  rawUrl: "/f/clip/raw",
  downloadUrl: "/f/clip/raw",
  getCommand: "pressbed get https://pressbed.example.com/f/clip",
  autoSummary: "A short demo.",
  transcript: "Hello there.",
  pipelineStatus: "done",
  pipelineDone: 4,
  pipelineTotal: 4,
  width: 1920,
  height: 1080,
  durationSeconds: 172,
  posterUrl: "/f/clip/derivatives/poster",
  shotUrl: "",
  siteUrl: "",
  files: [],
  filesTotal: 0,
  prevHref: "/f/before",
  prevTitle: "Before",
  nextHref: "",
  nextTitle: "",
  canEdit: true,
  trashed: false,
  expiresAt: "",
};

const props = (patch: Partial<ViewerData> = {}): AppProps =>
  viewerProps(chrome(), {
    ...base,
    archive: isZipFile("", patch.mimeType),
    ...patch,
  });

const render = (value: AppProps) =>
  ssr(ManagementApp, value).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

const names = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    path: `assets/file-${String(index).padStart(3, "0")}.txt`,
    size: 100 + index,
  }));

const mount = (value: AppProps, calls = makeCalls(), options: RecordingBrowserOptions = {}) =>
  HtmlPlay.make(ManagementApp, value).pipe(
    Effect.provide(recordingBrowser(calls, undefined, undefined, options)),
  );

const filesReply = (total: number, paths: ReadonlyArray<string>): DetailedJson => ({
  ok: true,
  status: 200,
  data: { ok: true, total, files: paths.map((path) => ({ path, sizeBytes: 0 })) },
});

const filesCalls = (calls: ReturnType<typeof makeCalls>) =>
  calls.apis.filter((call) => call.includes("/files"));

const FILES_FAILED: DetailedJson = { ok: false, status: 500, data: { ok: false } };

/** A ZIP page opened while its pipeline runs: the first poll says Done, then `files` answers. */
const openWhileRunning = (
  calls: ReturnType<typeof makeCalls>,
  patch: Partial<ViewerData>,
  files: (nth: number) => Effect.Effect<DetailedJson>,
) => {
  let asked = 0;
  return HtmlPlay.make(
    ManagementApp,
    props({
      kind: "media",
      mimeType: "application/zip",
      pipelineStatus: "running",
      pipelineDone: 1,
      pipelineTotal: 4,
      autoSummary: "",
      posterUrl: "",
      ...patch,
    }),
  ).pipe(
    Effect.provide(
      recordingBrowser(calls, undefined, undefined, {
        apiEffect: (_method, path) => {
          if (!path.includes("/files")) {
            return Effect.succeed<DetailedJson>({
              ok: true,
              status: 200,
              data: { draft: { pipelineStatus: "done", pipelineDone: 4, pipelineTotal: 4 } },
            });
          }
          asked += 1;
          return files(asked);
        },
      }),
    ),
  );
};

layer(TestHost.layer(), { buildPerTest: true })("file viewer SSR", (it) => {
  it.effect("draws a video with a speed selector, a poster, prev/next and the inspector", () =>
    Effect.gen(function* () {
      const result = yield* render(props());
      const html = result.html;
      assert.include(html, "<video");
      assert.include(html, 'src="/f/clip/raw"');
      assert.include(html, 'poster="/f/clip/derivatives/poster"');
      assert.include(html, "Playback speed");
      assert.include(html, "Demo clip");
      assert.include(html, "1920×1080");
      assert.include(html, "agent@host.example.com");
      assert.include(html, "pressbed get https://pressbed.example.com/f/clip");
      assert.include(html, 'href="/f/before"');
      assert.include(html, "Pipeline 4/4");
      assert.include(html, "Reindex");
      assert.include(html, "A short demo.");
      assert.deepStrictEqual(result.misses, []);
    }),
  );

  it.effect("draws audio and a zoomable image", () =>
    Effect.gen(function* () {
      const audio = (yield* render(props({ kind: "media", mimeType: "audio/mpeg", posterUrl: "" })))
        .html;
      assert.include(audio, "<audio");
      const picture = (yield* render(
        props({ kind: "media", mimeType: "image/png", posterUrl: "", rawUrl: "/f/clip/raw" }),
      )).html;
      assert.include(picture, "pb-zoom-img");
      assert.include(picture, 'data-zoom="100"');
      assert.include(picture, "Zoom");
    }),
  );

  it.effect("frames a live site and falls back to the static shot when there is no live URL", () =>
    Effect.gen(function* () {
      const live = (yield* render(
        props({
          kind: "site",
          mimeType: "",
          siteUrl: "https://sites.example.com/s/token/",
          shotUrl: "/f/clip/derivatives/site_shot",
          files: names(3),
          filesTotal: 3,
        }),
      )).html;
      assert.include(live, "<iframe");
      assert.include(live, 'src="https://sites.example.com/s/token/"');
      assert.include(live, "Open site");
      const fallback = (yield* render(
        props({
          kind: "site",
          mimeType: "",
          siteUrl: "",
          shotUrl: "/f/clip/derivatives/site_shot",
          files: names(3),
          filesTotal: 3,
        }),
      )).html;
      assert.notInclude(fallback, "<iframe");
      assert.include(fallback, "pb-site-shot");
      assert.include(fallback, "assets/file-000.txt");
      const bare = (yield* render(props({ kind: "site", mimeType: "", siteUrl: "", shotUrl: "" })))
        .html;
      assert.notInclude(bare, "<iframe");
    }),
  );

  it.effect("lists a ZIP as a file tree and pages a long manifest by 64", () =>
    Effect.gen(function* () {
      const result = yield* render(
        props({
          kind: "file",
          mimeType: "application/zip",
          posterUrl: "",
          files: names(64),
          filesTotal: 130,
        }),
      );
      const html = result.html;
      assert.include(html, "Files 130");
      assert.include(html, "1–64 of 130");
      assert.include(html, "assets/file-063.txt");
      assert.notInclude(html, "assets/file-064.txt");
    }),
  );

  it.effect("hides editing from a reader and marks a trashed file", () =>
    Effect.gen(function* () {
      const reader = (yield* render(props({ canEdit: false, tags: ["demo"] }))).html;
      assert.notInclude(reader, "Add tag");
      assert.notInclude(reader, "Remove tag");
      assert.notInclude(reader, "Reindex");
      const trashed = (yield* render(props({ trashed: true }))).html;
      assert.include(trashed, "Restore");
    }),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("file viewer interactions", (it) => {
  it.effect("adds and removes a tag with a post to the draft", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(props(), calls);
      yield* play.type(HtmlLocator.role("textbox", { name: "Add tag" }), "launch");
      yield* play.click(HtmlLocator.role("button", { name: "Add" }));
      yield* play.expect(Locator.text("launch")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove tag demo" }));
      yield* TestHost.settle;
      const paths = calls.posts.map((post) => post.path);
      assert.deepStrictEqual(paths, ["/dashboard/drafts/d1/tags", "/dashboard/drafts/d1/tags"]);
      assert.deepStrictEqual(calls.posts[0]?.body, { add_tag: "launch" });
      assert.deepStrictEqual(calls.posts[1]?.body, { remove_tag: "demo" });
      yield* play.expect(HtmlLocator.role("button", { name: "Remove tag demo" })).toBeAbsent();
    }),
  );

  it.effect("zooms an image and starts the pipeline again", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(
        props({ mimeType: "image/png", posterUrl: "", pipelineStatus: "failed" }),
        calls,
        { detailed: () => ({ ok: true, status: 200, data: { ok: true } }) },
      );
      yield* play.click(HtmlLocator.role("button", { name: "200%" }));
      yield* play
        .expect(Locator.and(Locator.className("pb-zoom"), Locator.attr("data-zoom", "200")))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: /Reindex/ }));
      yield* TestHost.settle;
      // The page then starts to poll the pipeline; the reindex is the first call.
      assert.strictEqual(calls.apis[0], "POST /api/drafts/clip/reindex");
    }),
  );

  it.effect("loads the next manifest page from the files API and pages back without a fetch", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(
        props({ kind: "site", mimeType: "", files: names(64), filesTotal: 70, posterUrl: "" }),
        calls,
        {
          detailed: () => ({
            ok: true,
            status: 200,
            data: {
              ok: true,
              total: 70,
              files: names(70)
                .slice(64)
                .map((file) => ({ path: file.path, sizeBytes: file.size })),
            },
          }),
        },
      );
      yield* play.click(HtmlLocator.role("button", { name: "Next" }));
      yield* TestHost.settle;
      assert.deepStrictEqual(calls.apis, ["GET /api/drafts/clip/files?offset=64&limit=64"]);
      yield* play.expect(Locator.text("65–70 of 70")).toExist();
      yield* play.expect(Locator.text("assets/file-069.txt")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Previous" }));
      yield* play.expect(Locator.text("1–64 of 70")).toExist();
      assert.strictEqual(calls.apis.length, 1);
    }),
  );

  it.effect("polls the pipeline while a file is processing and stops when it is done", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      let step = 0;
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props({ pipelineStatus: "running", pipelineDone: 1, autoSummary: "" }),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, undefined, undefined, {
            detailed: () => {
              step += 1;
              return {
                ok: true,
                status: 200,
                data: {
                  draft: {
                    pipelineStatus: step >= 2 ? "done" : "running",
                    pipelineDone: step >= 2 ? 4 : 2,
                    pipelineTotal: 4,
                    autoSummary: step >= 2 ? "Fresh summary." : "",
                  },
                },
              };
            },
          }),
        ),
      );
      yield* TestClock.adjust("2100 millis");
      yield* TestHost.settle;
      yield* TestClock.adjust("2100 millis");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("Fresh summary.")).toExist();
      yield* play.expect(Locator.text("Pipeline 4/4")).toExist();
      const polls = calls.apis.length;
      yield* TestClock.adjust("10 seconds");
      yield* TestHost.settle;
      assert.strictEqual(calls.apis.length, polls);
      // It asks the status route, which a reader may call, not the owner-only draft route.
      assert.strictEqual(calls.apis[0], "GET /api/drafts/clip/pipeline");
    }),
  );

  const pollingWith = (status: number) =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props({ pipelineStatus: "running", pipelineDone: 1, autoSummary: "" }),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, undefined, undefined, {
            detailed: () => ({ ok: false, status, data: { ok: false, error: "No." } }),
          }),
        ),
      );
      yield* TestClock.adjust("2100 millis");
      yield* TestHost.settle;
      yield* TestClock.adjust("10 seconds");
      yield* TestHost.settle;
      return { calls, play };
    });

  it.effect("stops polling when the status read is refused or the file is gone", () =>
    Effect.gen(function* () {
      for (const status of [403, 404]) {
        const { calls, play } = yield* pollingWith(status);
        assert.strictEqual(calls.apis.length, 1, `status ${status}`);
        yield* play
          .expect(Locator.text("Could not follow the processing. Reload to see the result."))
          .toExist();
      }
    }),
  );

  it.effect("keeps polling through a server error", () =>
    Effect.gen(function* () {
      const { calls } = yield* pollingWith(500);
      assert.isAbove(calls.apis.length, 2);
    }),
  );
  it.effect("falls back to the screenshot when the live site answers nothing in time", () =>
    Effect.gen(function* () {
      const play = yield* mount(
        props({
          kind: "site",
          mimeType: "",
          siteUrl: "https://sites.example.com/s/token/",
          shotUrl: "/f/clip/derivatives/site_shot",
          posterUrl: "",
        }),
        makeCalls(),
        { probe: () => Effect.never },
      );
      yield* play.expect(Locator.className("pb-site-frame")).toExist();
      yield* play.expect(Locator.className("pb-site-shot")).toBeAbsent();
      yield* TestClock.adjust("13 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.className("pb-site-frame")).toBeAbsent();
      yield* play.expect(Locator.className("pb-site-shot")).toExist();
      yield* play
        .expect(Locator.text("The live site did not load. This is its saved screenshot."))
        .toExist();
      // A retry shows the live frame again.
      yield* play.click(HtmlLocator.role("button", { name: "Try the live site" }));
      yield* play.expect(Locator.className("pb-site-frame")).toExist();
    }),
  );

  it.effect(
    "falls back to the screenshot when the connection is refused, even though the frame fires load",
    () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const play = yield* mount(
          props({
            kind: "site",
            mimeType: "",
            siteUrl: "https://sites.example.com/s/token/",
            shotUrl: "/f/clip/derivatives/site_shot",
            posterUrl: "",
          }),
          calls,
          { probe: () => Effect.succeed(false) },
        );
        // A refused connection still fires `load`, for the browser's own error page.
        document.querySelector("iframe")?.dispatchEvent(new Event("load"));
        yield* TestHost.settle;
        assert.deepStrictEqual(calls.probes, ["https://sites.example.com/s/token/"]);
        yield* play.expect(Locator.className("pb-site-frame")).toBeAbsent();
        yield* play.expect(Locator.className("pb-site-shot")).toExist();
        yield* play.expect(HtmlLocator.role("button", { name: "Try the live site" })).toExist();
      }),
  );

  it.effect("keeps the live frame when the site answers", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(
        props({
          kind: "site",
          mimeType: "",
          siteUrl: "https://sites.example.com/s/token/",
          shotUrl: "/f/clip/derivatives/site_shot",
          posterUrl: "",
        }),
        calls,
      );
      yield* TestHost.settle;
      yield* TestClock.adjust("13 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.className("pb-site-frame")).toExist();
      yield* play.expect(Locator.className("pb-site-shot")).toBeAbsent();
    }),
  );

  it.effect("ignores a second Next click while the first page is still loading", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const all = names(150);
      const play = yield* mount(
        props({
          kind: "site",
          mimeType: "",
          files: all.slice(0, 64),
          filesTotal: 150,
          posterUrl: "",
        }),
        calls,
        {
          apiEffect: (_method, path) => {
            const offset = Number(/offset=(\d+)/u.exec(path)?.[1] ?? 0);
            return Effect.sleep("1 second").pipe(
              Effect.as({
                ok: true,
                status: 200,
                data: {
                  ok: true,
                  total: 150,
                  files: all
                    .slice(offset, offset + 64)
                    .map((file) => ({ path: file.path, sizeBytes: file.size })),
                },
              }),
            );
          },
        },
      );
      yield* play.click(HtmlLocator.role("button", { name: "Next" }));
      yield* play.click(HtmlLocator.role("button", { name: "Next" }));
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      assert.deepStrictEqual(calls.apis, ["GET /api/drafts/clip/files?offset=64&limit=64"]);
      yield* play.expect(Locator.text("65–128 of 150")).toExist();
      yield* play.expect(Locator.text("assets/file-064.txt")).toExist();
      // The pager moves on from the page that is shown, and Next still works.
      yield* play.click(HtmlLocator.role("button", { name: "Next" }));
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("129–150 of 150")).toExist();
    }),
  );

  it.effect("reads a ZIP's entries again when its pipeline finishes while the page is open", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      let polls = 0;
      const entries = names(3).map((file) => ({ path: file.path, sizeBytes: 0 }));
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props({
          kind: "media",
          mimeType: "application/zip",
          pipelineStatus: "queued",
          pipelineDone: 0,
          autoSummary: "",
          posterUrl: "",
          files: [],
          filesTotal: 0,
        }),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, undefined, undefined, {
            detailed: (_method, path) =>
              path.includes("/files")
                ? { ok: true, status: 200, data: { ok: true, total: 3, files: entries } }
                : (() => {
                    polls += 1;
                    return {
                      ok: true,
                      status: 200,
                      data: {
                        draft: {
                          pipelineStatus: polls >= 2 ? "done" : "running",
                          pipelineDone: polls >= 2 ? 4 : 1,
                          pipelineTotal: 4,
                        },
                      },
                    };
                  })(),
          }),
        ),
      );
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("assets/file-002.txt")).toExist();
      assert.include(calls.apis, "GET /api/drafts/clip/files?offset=0&limit=64");
    }),
  );

  it.effect("reads the entries of a .zip sent as octet-stream when its pipeline finishes", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* openWhileRunning(
        calls,
        { mimeType: "application/octet-stream", archive: true, files: [], filesTotal: 0 },
        () => Effect.succeed(filesReply(2, ["inner/a.txt", "inner/b.txt"])),
      );
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("inner/b.txt")).toExist();
      assert.deepStrictEqual(filesCalls(calls), ["GET /api/drafts/clip/files?offset=0&limit=64"]);
    }),
  );

  it.effect("keeps the old entries on screen until the reindexed list arrives", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* openWhileRunning(calls, { files: names(3), filesTotal: 3 }, () =>
        Effect.sleep("30 seconds").pipe(Effect.as(filesReply(2, ["new/a.txt", "new/b.txt"]))),
      );
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      // The request is still out: the list that was there has not gone.
      yield* play.expect(Locator.text("assets/file-000.txt")).toExist();
      yield* TestClock.adjust("30 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("new/b.txt")).toExist();
      yield* play.expect(Locator.text("assets/file-000.txt")).toBeAbsent();
    }),
  );

  it.effect("keeps the old entries when the reindexed list fails, and retries on request", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* openWhileRunning(calls, { files: names(3), filesTotal: 3 }, (nth) =>
        Effect.succeed(nth === 1 ? FILES_FAILED : filesReply(2, ["new/a.txt", "new/b.txt"])),
      );
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("assets/file-000.txt")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
      yield* TestHost.settle;
      yield* play.expect(Locator.text("new/b.txt")).toExist();
      yield* play.expect(Locator.text("assets/file-000.txt")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Try again" })).toBeAbsent();
      assert.deepStrictEqual(filesCalls(calls), [
        "GET /api/drafts/clip/files?offset=0&limit=64",
        "GET /api/drafts/clip/files?offset=0&limit=64",
      ]);
    }),
  );

  it.effect("offers a retry when a ZIP opened while queued fails to list its entries", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* openWhileRunning(calls, { files: [], filesTotal: 0 }, (nth) =>
        Effect.succeed(nth === 1 ? FILES_FAILED : filesReply(1, ["only/one.txt"])),
      );
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
      yield* TestHost.settle;
      yield* play.expect(Locator.text("only/one.txt")).toExist();
    }),
  );
});
