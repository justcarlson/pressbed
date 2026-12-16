import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";
import {
  activeCapabilities,
  Approval,
  Authorize,
  CurrentSurface,
  toMcpTools,
  toOpenApiSpec,
} from "@pressbed/capability";

import {
  exportSiteGithub,
  exportSiteGithubCapability,
  exportStaticCartridge,
  SiteGithubFailure,
  SiteGithubHost,
} from "../src/index.ts";
import type { ExportFile, SiteGithubHostService } from "../src/index.ts";
import { text } from "./fixtures.ts";

const SITE: ReadonlyArray<ExportFile> = [
  { path: "index.html", bytes: text("<h1>Hi</h1>") },
  { path: "app.js", bytes: text("console.log(1)") },
  { path: "logo.png", bytes: new Uint8Array([137, 80, 78, 71]) },
];

interface Script {
  readonly files?: ReadonlyArray<ExportFile>;
  readonly blocked?: boolean;
  /** The scan fails when any page holds this text. */
  readonly blockOn?: string;
  /** `gh repo clone` fails when the branch is missing. */
  readonly newBranch?: boolean;
  readonly clean?: boolean;
}

const hostWith = (log: Array<string>, script: Script = {}) => {
  const service: SiteGithubHostService = {
    source: () => {
      log.push("source");
      return Effect.succeed(script.files ?? SITE);
    },
    scan: (pages) => {
      log.push(`scan:${Object.keys(pages).sort().join(",")}`);
      const hit =
        script.blockOn !== undefined &&
        Object.values(pages).some((page) => page.includes(script.blockOn ?? ""));
      return script.blocked === true || hit
        ? Effect.fail(new SiteGithubFailure({ reason: "blocked", message: "credential found" }))
        : Effect.void;
    },
    run: (program, args) => {
      log.push(`${program} ${args.join(" ")}`);
      if (script.newBranch === true && program === "gh" && args.includes("--branch")) {
        return Effect.fail(new SiteGithubFailure({ reason: "git", message: "no branch" }));
      }
      return Effect.succeed(
        args[0] === "status" ? (script.clean === true ? "" : " M index.html\n") : "",
      );
    },
    stage: () => {
      log.push("stage");
      return Effect.succeed("/tmp/stage");
    },
    write: (_dir, files) => {
      log.push(`write:${files.length}`);
      return Effect.void;
    },
    remove: () => Effect.sync(() => void log.push("remove")),
  };
  return Layer.succeed(SiteGithubHost, SiteGithubHost.of(service));
};

const onCli = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(CurrentSurface, "cli"));

const call = (log: Array<string>, script?: Script) =>
  onCli(exportSiteGithubCapability.handler({ ref: "art1", repo: "octo/site" })).pipe(
    Effect.provide(Layer.mergeAll(hostWith(log, script), Approval.allowAll, Authorize.allowAll)),
  );

describe("export_site_github", () => {
  it.effect("is refused on the HTTP server and on /mcp, before any step runs", () =>
    Effect.gen(function* surfaces() {
      const log: Array<string> = [];
      const gate = Layer.mergeAll(hostWith(log), Approval.allowAll, Authorize.allowAll);
      const onHttp = yield* exportSiteGithubCapability
        .handler({ ref: "art1", repo: "octo/site" })
        .pipe(Effect.provide(gate), Effect.flip);
      const onMcp = yield* exportSiteGithubCapability
        .handler({ ref: "art1", repo: "octo/site" })
        .pipe(Effect.provideService(CurrentSurface, "mcp"), Effect.provide(gate), Effect.flip);

      assert.isTrue(Predicate.isTagged(onHttp, "AuthorizationDenied"));
      assert.isTrue(Predicate.isTagged(onMcp, "AuthorizationDenied"));
      assert.deepStrictEqual(log, []);
    }),
  );

  it("is not offered as an HTTP route or an MCP tool", () => {
    assert.deepStrictEqual(exportSiteGithub.surfaces, ["cli"]);
    assert.deepStrictEqual(
      Object.keys(toOpenApiSpec([exportSiteGithub], { title: "t", version: "1" }).paths),
      [],
    );
    assert.deepStrictEqual(
      toMcpTools([exportSiteGithubCapability]).map((tool) => tool.name),
      [],
    );
  });

  it.effect("needs approval and runs no step when it is refused", () =>
    Effect.gen(function* refused() {
      const log: Array<string> = [];
      const denied = yield* onCli(
        exportSiteGithubCapability.handler({ ref: "art1", repo: "octo/site" }),
      ).pipe(
        Effect.provide(Layer.mergeAll(hostWith(log), Approval.denyAll, Authorize.allowAll)),
        Effect.flip,
      );

      assert.isTrue(Predicate.isTagged(denied, "ApprovalDenied"));
      assert.deepStrictEqual(log, []);
    }),
  );

  it.effect("scans the pages before it stages, clones or pushes", () =>
    Effect.gen(function* blocked() {
      const log: Array<string> = [];
      const failure = yield* call(log, { blocked: true }).pipe(Effect.flip);

      assert.isTrue(Predicate.isTagged(failure, "SiteGithubFailure"));
      assert.deepStrictEqual(log, ["source", "scan:app.js,index.html"]);
    }),
  );

  it.effect("pushes to an existing branch without force and cleans up", () =>
    Effect.gen(function* published() {
      const log: Array<string> = [];
      const out = yield* call(log);

      assert.deepStrictEqual(out, {
        repo: "octo/site",
        branch: "gh-pages",
        files: 3,
        committed: true,
      });
      assert.deepStrictEqual(log, [
        "source",
        "scan:app.js,index.html",
        "stage",
        "gh repo clone octo/site /tmp/stage -- --branch gh-pages --single-branch",
        "git rm -r -q --ignore-unmatch -- .",
        "write:3",
        "git add -A",
        "git status --porcelain",
        "git commit -q -m Publish static site",
        "git push origin gh-pages",
        "remove",
      ]);
      assert.isFalse(log.some((line) => /--force|--force-with-lease|\s-f\b|\+gh-pages/.test(line)));
    }),
  );

  it.effect("starts a new branch with no history when the branch is missing", () =>
    Effect.gen(function* fresh() {
      const log: Array<string> = [];
      const out = yield* call(log, { newBranch: true });

      assert.isTrue(out.committed);
      assert.isTrue(log.includes("git checkout --orphan gh-pages"));
      assert.isTrue(log.includes("git push origin gh-pages"));
    }),
  );

  it.effect("does not commit or push when nothing changed", () =>
    Effect.gen(function* unchanged() {
      const log: Array<string> = [];
      const out = yield* call(log, { clean: true });

      assert.isFalse(out.committed);
      assert.isFalse(log.some((line) => line.startsWith("git push")));
      assert.strictEqual(log.at(-1), "remove");
    }),
  );

  it.effect("refuses names that could pass a flag or leave the repository", () =>
    Effect.gen(function* names() {
      const log: Array<string> = [];
      const gate = Layer.mergeAll(hostWith(log), Approval.allowAll, Authorize.allowAll);
      const run = (input: { repo: string; branch?: string; message?: string }) =>
        onCli(exportSiteGithubCapability.handler({ ref: "art1", ...input })).pipe(
          Effect.provide(gate),
          Effect.flip,
        );

      const refusals = yield* Effect.all([
        run({ repo: "--upload-pack=x/y" }),
        run({ repo: "octo/site/extra" }),
        run({ repo: "octo/site", branch: "-D" }),
        run({ repo: "octo/site", branch: "a..b" }),
        run({ repo: "octo/site", message: "--amend" }),
      ]);

      assert.isTrue(refusals.every((failure) => Predicate.isTagged(failure, "SiteGithubFailure")));
      assert.deepStrictEqual(log, []);
    }),
  );

  it.effect("refuses a site that carries a path outside its root", () =>
    Effect.gen(function* escaped() {
      const log: Array<string> = [];
      const failure = yield* call(log, {
        files: [{ path: "../outside.html", bytes: text("x") }],
      }).pipe(Effect.flip);

      assert.isTrue(Predicate.isTagged(failure, "SiteGithubFailure"));
      assert.deepStrictEqual(log, ["source"]);
    }),
  );

  it.effect("refuses a .git path in any case or depth before any scan, clone or write", () =>
    Effect.gen(function* gitPaths() {
      for (const path of [".git/config", ".GIT/hooks/pre-commit", "sub/.git/config", "a/.Git"]) {
        const log: Array<string> = [];
        const failure = yield* call(log, {
          files: [
            { path: "index.html", bytes: text("<h1>Hi</h1>") },
            { path, bytes: text("x") },
          ],
        }).pipe(Effect.flip);

        assert.isTrue(Predicate.isTagged(failure, "SiteGithubFailure"), path);
        assert.deepStrictEqual(log, ["source"], path);
      }
    }),
  );

  it.effect("still accepts names that only contain git", () =>
    Effect.gen(function* lookalikes() {
      const log: Array<string> = [];
      const out = yield* call(log, {
        files: [
          { path: "index.html", bytes: text("<h1>Hi</h1>") },
          { path: ".github/pages.md", bytes: text("x") },
          { path: "docs/.gitkeep", bytes: text("") },
        ],
      });

      assert.isTrue(out.committed);
    }),
  );

  it.effect("scans every plain-text file, not only the known text extensions", () =>
    Effect.gen(function* scanned() {
      const log: Array<string> = [];
      const failure = yield* call(log, {
        blockOn: "TOKEN-IN-FILE",
        files: [
          { path: "index.html", bytes: text("<h1>Hi</h1>") },
          { path: "config.yml", bytes: text("key: TOKEN-IN-FILE") },
          { path: "logo.png", bytes: new Uint8Array([137, 80, 78, 71, 0, 1]) },
        ],
      }).pipe(Effect.flip);

      assert.isTrue(Predicate.isTagged(failure, "SiteGithubFailure"));
      assert.deepStrictEqual(log, ["source", "scan:config.yml,index.html"]);
      for (const path of ["leak.xhtml", "README", "notes/CHANGELOG"]) {
        const other: Array<string> = [];
        const blocked = yield* call(other, {
          blockOn: "TOKEN-IN-FILE",
          files: [
            { path: "index.html", bytes: text("<h1>Hi</h1>") },
            { path, bytes: text("see TOKEN-IN-FILE") },
          ],
        }).pipe(Effect.flip);

        assert.isTrue(Predicate.isTagged(blocked, "SiteGithubFailure"), path);
        assert.isFalse(other.includes("stage"), path);
      }
    }),
  );
});

describe("exportStaticCartridge", () => {
  it("serves its capability only while enabled", () => {
    assert.strictEqual(activeCapabilities(exportStaticCartridge("enabled")).length, 1);
    assert.strictEqual(activeCapabilities(exportStaticCartridge("disabled")).length, 0);
    assert.strictEqual(activeCapabilities(exportStaticCartridge("removed")).length, 0);
  });
});
