/**
 * Black-box parity: the legacy Python CLI and the bundled Node command run as real subprocesses
 * against a real Pressbed server each. Every step runs on both sides, and the scrubbed exit code,
 * stdout (parsed as JSON when it is JSON) and stderr must match exactly. Side effects are compared
 * through the server (list, history, download) and through the files in `HOME`.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { csrfOf, firstCookie, send, TOKEN } from "../../server/test/support/blackbox.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import { exec, field, putBoth, PYTHON, REPO, runBoth, Sides, sidesLayer } from "./support/dual.ts";
import type { Args, Pair, RunOptions, Side } from "./support/dual.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const TIMEOUT = { timeout: 120_000 };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const doc = (title: string, body = "Body text."): string => `# ${title}\n\n${body}\n`;

describe("cli parity", () => {
  it.layer(sidesLayer, { timeout: 120_000 })("python and node, side by side", (it) => {
    /** Run a step on both sides, require the expected exit code, and require equal observations. */
    const same = (label: string, args: Args, code: number, options: RunOptions = {}) =>
      Effect.gen(function* () {
        const sides = yield* Sides;
        const { pair, seen } = yield* runBoth(sides, args, options);
        assert.strictEqual(
          pair.python.code,
          code,
          `${label}: python exit\n${pair.python.stdout}\n${pair.python.stderr}`,
        );
        assert.deepStrictEqual(seen[1], seen[0], `${label}: node differs from python`);
        return pair;
      });

    const draft = (pair: Pair) => (side: Side) => field(pair[side.label], "draftId");

    it.effect(
      "prints the same version and rejects the same bad options",
      () =>
        Effect.gen(function* () {
          const version = yield* same("version", ["--version"], 0);
          assert.strictEqual(version.node.stdout, "pressbed 0.6.0\n");
          yield* same("unknown option", ["--no-such-option"], 2, { bare: true });
          yield* same("unknown option json", ["--json", "--no-such-option"], 2, { bare: true });
          yield* same("bad mode", ["x.md", "--mode", "loud", "--json"], 2, { bare: true });
          yield* same("new and slug", ["x.md", "--new", "--slug", "a", "--json"], 2, {
            bare: true,
          });
          yield* same("bad slug", ["x.md", "--slug", "Bad Slug!", "--json"], 2, { bare: true });
          yield* same("missing file", ["missing.md", "--json"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "uploads, updates and lists a markdown file with the same envelopes",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          putBoth(sides, "plan.md", doc("Plan", "First version."));
          const first = yield* same(
            "upload",
            [
              "plan.md",
              "--json",
              "--slug",
              "parity-plan",
              "--description",
              "A plan",
              "--tag",
              "alpha,beta",
              "--favorite",
              "--theme",
              "warm-editorial",
              "--mode",
              "dark",
            ],
            0,
          );
          assert.strictEqual(field(first.node, "publicUrl").endsWith("/d/parity-plan"), true);
          putBoth(sides, "plan.md", doc("Plan", "Second version."));
          const second = yield* same("update", ["plan.md", "--json", "--slug", "parity-plan"], 0);
          assert.strictEqual(field(second.node, "draftId"), field(first.node, "draftId"));
          yield* same("list", ["list", "--json"], 0);
          yield* same("list by tag", ["list", "--json", "--tag", "alpha"], 0);
          yield* same("list favorites", ["list", "--json", "--view", "favorites"], 0);
          yield* same("list search", ["list", "--json", "--q", "plan", "--sort", "title"], 0);
          yield* same("list text", ["list"], 0);
          yield* same("history", (side) => ["history", draft(first)(side), "--json"], 0);
          yield* same("history text", (side) => ["history", draft(first)(side)], 0);
        }),
      TIMEOUT,
    );

    it.effect(
      "uploads text, html, a folder, files-json and metadata the same way",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          putBoth(sides, "note.txt", "Just a note.\nTwo lines.\n");
          yield* same("text", ["note.txt", "--json", "--slug", "parity-note"], 0);
          const html =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            "<title>Page</title></head><body><main><h1>Page</h1></main></body></html>";
          putBoth(sides, "page.html", html);
          yield* same("html", ["page.html", "--json", "--slug", "parity-page"], 0);
          putBoth(sides, "site/index.html", html.replace("Page", "Site home"));
          putBoth(
            sides,
            "site/about.html",
            html.replace("<title>Page", "<title>About").replace("<h1>Page", "<h1>About"),
          );
          putBoth(sides, "site/style.css", "body { color: #123456; }\n");
          yield* same("folder", ["site", "--json", "--slug", "parity-site"], 0);
          putBoth(
            sides,
            "files.json",
            `[{"path":"index.html","html":${JSON.stringify(html)}},{"path":"more.html","html":${JSON.stringify(html.replace("Page", "More"))}}]`,
          );
          yield* same(
            "files-json",
            ["--files-json", "files.json", "--json", "--slug", "parity-multi"],
            0,
          );
          yield* same(
            "file and files-json",
            ["note.txt", "--files-json", "files.json", "--json"],
            2,
          );
          putBoth(
            sides,
            "meta.json",
            '{"repoHost":"github.com","repoOrg":"justcarlson","repoName":"pressbed","branch":"main"}',
          );
          yield* same(
            "metadata",
            ["note.txt", "--json", "--slug", "parity-meta", "--metadata-file", "meta.json"],
            0,
          );
          yield* same("new draft", ["note.txt", "--json", "--new"], 0);
          yield* same("explicit subcommand", ["upload", "note.txt", "--json", "--new"], 0);
          yield* same("empty folder", ["empty-folder", "--json"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "targets a draft by id and keeps the same draft",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          putBoth(sides, "a.md", doc("Alpha"));
          const made = yield* same("create", ["a.md", "--json", "--slug", "parity-draft"], 0);
          putBoth(sides, "a.md", doc("Alpha", "Changed."));
          const again = yield* same(
            "by draft id",
            (side) => ["a.md", "--json", "--draft", draft(made)(side)],
            0,
          );
          assert.strictEqual(field(again.node, "draftId"), field(made.node, "draftId"));
          yield* same("both draft and new", ["a.md", "--json", "--draft", "x", "--new"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "manages favorites, archive, tags, disable and delete the same way",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          putBoth(sides, "m.md", doc("Managed"));
          const made = yield* same("create", ["m.md", "--json", "--slug", "parity-managed"], 0);
          const id = draft(made);
          yield* same("favorite", (s) => ["favorite", id(s), "--json"], 0);
          yield* same("unfavorite", (s) => ["unfavorite", id(s), "--json"], 0);
          yield* same("archive", (s) => ["archive", id(s), "--json"], 0);
          yield* same("list archived", ["list", "--json", "--archived"], 0);
          yield* same("unarchive", (s) => ["unarchive", id(s), "--json"], 0);
          yield* same("tag add", (s) => ["tag", id(s), "+red", "+blue", "--json"], 0);
          yield* same("tag remove", (s) => ["tag", id(s), "-red", "--json"], 0);
          yield* same("tag set", (s) => ["tag", id(s), "--set", "one,two", "--json"], 0);
          yield* same("tag option add", (s) => ["tag", id(s), "--add", "three", "--json"], 0);
          yield* same("tag bad", (s) => ["tag", id(s), "--add", "Bad Tag!", "--json"], 1);
          yield* same("disable", (s) => ["disable", id(s), "--reason", "paused", "--json"], 0);
          yield* same("enable", (s) => ["enable", id(s), "--json"], 0);
          yield* same("delete", (s) => ["delete", id(s), "--json"], 0);
          yield* same("delete again", (s) => ["delete", id(s), "--json"], 1);
          yield* same("favorite missing", ["favorite", "nodraft0000", "--json"], 1);
        }),
      TIMEOUT,
    );

    it.effect(
      "shares a draft with the same grants and revokes them",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          putBoth(sides, "s.md", doc("Shared"));
          const made = yield* same("create", ["s.md", "--json", "--slug", "parity-shared"], 0);
          const id = draft(made);
          yield* same(
            "share visibility",
            (s) => ["share", id(s), "--visibility", "workspace", "--json"],
            0,
          );
          yield* same(
            "share grant",
            (s) => [
              "share",
              id(s),
              "--grant-email",
              "reader@example.test",
              "--role",
              "viewer",
              "--json",
            ],
            0,
          );
          yield* same("share show", (s) => ["share", id(s), "--json"], 0);
          yield* same(
            "share revoke",
            (s) => ["share", id(s), "--revoke-email", "reader@example.test", "--json"],
            0,
          );
          yield* same(
            "upload with grants",
            [
              "s.md",
              "--json",
              "--slug",
              "parity-grants",
              "--visibility",
              "workspace",
              "--grant-email",
              "a@example.test",
              "--grant-role",
              "editor",
            ],
            0,
          );
        }),
      TIMEOUT,
    );

    it.effect(
      "checks, downloads and prints source the same way",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          putBoth(sides, "c.md", doc("Checked", "Some **bold** text."));
          yield* same("check ok", ["check", "c.md", "--json"], 0);
          yield* same("check text", ["check", "c.md"], 0);
          putBoth(
            sides,
            "bad.html",
            "<!doctype html><title>x</title><body><script>1</script></body>",
          );
          yield* same("check flagged", ["check", "bad.html", "--json"], 0);
          const made = yield* same("create", ["c.md", "--json", "--slug", "parity-check"], 0);
          const id = draft(made);
          yield* same("print source", (s) => ["download", id(s), "--print-source"], 0);
          yield* same(
            "print source json",
            (s) => ["download", id(s), "--print-source", "--json"],
            0,
          );
          yield* same("download", (s) => ["download", id(s), "--json"], 0);
          const files = [sides.python, sides.node].map((side) =>
            readdirSync(side.work)
              .filter((name) => name.endsWith(".md") && name !== "c.md")
              .map((name) => readFileSync(join(side.work, name), "utf8")),
          );
          assert.deepStrictEqual(files[1], files[0]);
          assert.isAbove(files[0]?.length ?? 0, 0);
          yield* same("download again picks a new name", (s) => ["download", id(s), "--json"], 0);
        }),
      TIMEOUT,
    );

    it.effect(
      "lists themes and typography and reports who is signed in",
      () =>
        Effect.gen(function* () {
          yield* same("themes", ["themes", "--json"], 0);
          yield* same("themes text", ["themes"], 0);
          yield* same("typography", ["typography", "--json"], 0);
          yield* same("whoami", ["whoami", "--json"], 0);
          yield* same("whoami text", ["whoami"], 0);
        }),
      TIMEOUT,
    );

    it.effect(
      "saves, uses and removes a key the same way, and keeps the file private",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const bare = { bare: true } satisfies RunOptions;
          yield* same("no key", ["whoami", "--json"], 1, {
            ...bare,
            env: { PRESSBED_BASE_URL: null },
          });
          yield* same(
            "auth set from stdin",
            (s) => ["auth", "set", "--base-url", s.base, "--json"],
            0,
            { ...bare, stdin: `${TOKEN}\n` },
          );
          const files = [sides.python, sides.node].map((side) => {
            const path = join(side.home, ".pressbed", "credentials.json");
            return {
              exists: existsSync(path),
              mode: existsSync(path) ? statSync(path).mode & 0o777 : 0,
            };
          });
          assert.deepStrictEqual(files[1], files[0]);
          assert.strictEqual(files[1]?.mode, 0o600);
          yield* same(
            "whoami from saved key",
            (s) => ["whoami", "--base-url", s.base, "--json"],
            0,
            bare,
          );
          yield* same("whoami from saved default", ["whoami", "--json"], 0, bare);
          yield* same(
            "auth logout",
            (s) => ["auth", "logout", "--base-url", s.base, "--json"],
            0,
            bare,
          );
          yield* same("whoami after logout", ["whoami", "--json"], 1, bare);
        }),
      TIMEOUT,
    );

    it.effect(
      "creates, lists and revokes keys the same way",
      () =>
        Effect.gen(function* () {
          const made = yield* same("create", ["keys", "create", "parity-key", "--json"], 0);
          yield* same("list", ["keys", "list", "--json"], 0);
          yield* same("list text", ["keys", "list"], 0);
          const id = (side: Side) => {
            const value = made[side.label].json;
            const record = isRecord(value) ? value["apiKey"] : undefined;
            const key = isRecord(record) ? record["id"] : "";
            return typeof key === "string" ? key : "";
          };
          yield* same("revoke", (s) => ["keys", "revoke", id(s), "--json"], 0);
          yield* same("revoke again", (s) => ["keys", "revoke", id(s), "--json"], 1);
        }),
      TIMEOUT,
    );

    it.effect(
      "reads the legacy ~/.tailplan config and the TAILPLAN_* names the same way",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          // The legacy names alone still work, and they warn once.
          yield* same("legacy env names", (s) => ["whoami", "--json", "--base-url", s.base], 0, {
            bare: true,
            env: { TAILPLAN_API_KEY: TOKEN },
          });
          yield* same("conflicting names", ["whoami", "--json"], 1, {
            env: { TAILPLAN_API_KEY: "another-key-0123456789" },
          });
          // A legacy config folder is read when the new one is absent.
          // A fresh home holds only the old folder, so the old folder is the one that is read.
          const oldHomes = new Map<string, string>();
          for (const side of [sides.python, sides.node]) {
            const home = yield* tempDir;
            const folder = join(home, ".tailplan");
            mkdirSync(folder, { recursive: true });
            writeFileSync(join(folder, "token"), `${TOKEN}\n`, { mode: 0o600 });
            oldHomes.set(side.label, home);
          }
          yield* same("legacy config folder", ["whoami", "--json"], 0, {
            env: (side) => ({ HOME: oldHomes.get(side.label) ?? "", PRESSBED_API_KEY: null }),
          });
          // The old folder is not rewritten into the new one.
          assert.strictEqual(existsSync(join(oldHomes.get("node") ?? "", ".pressbed")), false);
        }),
      TIMEOUT,
    );

    it.effect(
      "connects with a one-time code and installs the skill the same way",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const codes = new Map<string, string>();
          for (const side of [sides.python, sides.node]) {
            const page = yield* send(side.server, "/dashboard", {
              accept: "text/html",
              token: null,
            });
            const login = firstCookie(page);
            const signIn = yield* send(side.server, "/auth/sign-in", {
              accept: "text/html",
              token: null,
              method: "POST",
              body: new URLSearchParams({
                csrf: csrfOf(page.text),
                next: "/dashboard",
                token: TOKEN,
              }).toString(),
              headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: login },
            });
            const session = firstCookie(signIn);
            const dashboard = yield* send(side.server, "/dashboard", {
              accept: "text/html",
              token: null,
              headers: { Cookie: session },
            });
            const minted = yield* send(side.server, "/connect/code", {
              accept: "application/json",
              token: null,
              method: "POST",
              json: { csrf: csrfOf(dashboard.text) },
              headers: { Cookie: session },
            });
            const code = /"code":\s*"([^"]+)"/u.exec(minted.text)?.[1] ?? "";
            assert.notStrictEqual(code, "", minted.text);
            codes.set(side.label, code);
          }
          const connected = yield* same(
            "connect --code",
            (s) => [
              "connect",
              s.base,
              "--code",
              codes.get(s.label) ?? "",
              "--allow-insecure-http",
              "--client-name",
              "parity",
              "--json",
            ],
            0,
            { bare: true },
          );
          const trees = [sides.python, sides.node].map((side) => ({
            skill: existsSync(join(side.home, ".claude", "skills", "pressbed", "SKILL.md")),
            credentials: existsSync(join(side.home, ".pressbed", "credentials.json")),
          }));
          assert.deepStrictEqual(trees[1], trees[0]);
          assert.strictEqual(trees[1]?.credentials, true);
          assert.strictEqual(
            JSON.stringify(connected.node.stdout).includes(TOKEN),
            false,
            "the key must not be printed",
          );
          yield* same("whoami with the connected key", ["whoami", "--json"], 0, { bare: true });
          yield* same(
            "connect with a used code",
            (s) => [
              "connect",
              s.base,
              "--code",
              codes.get(s.label) ?? "",
              "--allow-insecure-http",
              "--json",
            ],
            1,
            {
              bare: true,
            },
          );
        }),
      TIMEOUT,
    );

    it.effect(
      "installs the same skill files",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const target = (side: Side) => join(side.work, "skills-out");
          yield* same(
            "skill install into a folder",
            (s) => ["skill", "install", "--dir", target(s), "--json"],
            0,
          );
          const digests = [sides.python, sides.node].map((side) =>
            createHash("sha256")
              .update(readFileSync(join(target(side), "pressbed", "SKILL.md")))
              .digest("hex"),
          );
          assert.deepStrictEqual(digests[1], digests[0]);
          yield* same("skill install to home", ["skill", "install", "--json"], 0);
          const homes = [sides.python, sides.node].map((side) =>
            existsSync(join(side.home, ".claude", "skills", "pressbed", "SKILL.md")),
          );
          assert.deepStrictEqual(homes[1], homes[0]);
        }),
      TIMEOUT,
    );

    // The commands below exist only in the Node command, so there is nothing to compare with.
    const runNode = (args: ReadonlyArray<string>, home: string, stdin?: string) =>
      Effect.gen(function* () {
        const sides = yield* Sides;
        const out = yield* exec(sides.node, args, {
          bare: true,
          env: { HOME: home, XDG_CONFIG_HOME: null },
          ...(stdin === undefined ? {} : { stdin }),
        });
        const parsed = Option.getOrUndefined(decodeJson(out.stdout));
        return { ...out, json: isRecord(parsed) ? parsed : {} };
      });
    const mode = (path: string) => statSync(path).mode & 0o777;

    it.effect(
      "init writes a working local stack with private secrets",
      () =>
        Effect.gen(function* () {
          const home = yield* tempDir;
          const dir = join(home, "pod");
          const made = yield* runNode(["init", dir, "--mode", "local", "--json"], home);
          assert.strictEqual(made.code, 0, made.stderr);
          assert.strictEqual(made.json["ok"], true);
          assert.strictEqual(made.json["mode"], "local");
          assert.deepStrictEqual(made.json["files"], ["compose.yaml", ".env", ".gitignore"]);
          assert.strictEqual(mode(join(dir, ".env")), 0o600);
          const env = readFileSync(join(dir, ".env"), "utf8");
          assert.match(env, /^PRESSBED_TOKEN=[A-Za-z0-9_-]{20,}$/mu);
          assert.include(readFileSync(join(dir, ".gitignore"), "utf8"), ".env");
          assert.include(
            readFileSync(join(dir, "compose.yaml"), "utf8"),
            "ghcr.io/justcarlson/pressbed",
          );
          const again = yield* runNode(["init", dir, "--mode", "local", "--json"], home);
          assert.strictEqual(again.code, 1);
          assert.include(String(again.json["error"]), "--force");
          const forced = yield* runNode(
            ["init", dir, "--mode", "local", "--force", "--json"],
            home,
          );
          assert.strictEqual(forced.code, 0, forced.stderr);
          assert.strictEqual(
            readFileSync(join(dir, ".env"), "utf8"),
            env,
            "--force keeps the token",
          );
        }),
      TIMEOUT,
    );

    it.effect(
      "init makes the proxy, tailscale and cloudflare layouts",
      () =>
        Effect.gen(function* () {
          const home = yield* tempDir;
          const needsUrl = yield* runNode(
            ["init", join(home, "p0"), "--mode", "proxy", "--json"],
            home,
          );
          assert.strictEqual(needsUrl.code, 1);
          assert.include(String(needsUrl.json["error"]), "--base-url");
          const proxy = yield* runNode(
            [
              "init",
              join(home, "p1"),
              "--mode",
              "proxy",
              "--base-url",
              "https://docs.example.test",
              "--json",
            ],
            home,
          );
          assert.strictEqual(proxy.code, 0, proxy.stderr);
          assert.deepStrictEqual(proxy.json["files"], [
            "compose.yaml",
            "Caddyfile",
            ".env",
            ".gitignore",
            "secrets/upload_token",
            "secrets/session_secret",
          ]);
          assert.strictEqual(proxy.json["baseUrl"], "https://docs.example.test");
          assert.strictEqual(mode(join(home, "p1", "secrets", "upload_token")), 0o600);
          assert.strictEqual(mode(join(home, "p1", "secrets")), 0o700);
          assert.include(readFileSync(join(home, "p1", "Caddyfile"), "utf8"), "docs.example.test");
          // The root entrypoint makes /run/tailplan before it drops privileges, so it needs a tmpfs.
          assert.include(
            readFileSync(join(home, "p1", "compose.yaml"), "utf8"),
            "- /run/tailplan:size=1m,mode=0700",
          );
          const tailscale = yield* runNode(
            ["init", join(home, "t1"), "--mode", "tailscale", "--hostname", "docs", "--json"],
            home,
          );
          assert.strictEqual(tailscale.code, 0, tailscale.stderr);
          assert.strictEqual(tailscale.json["hostname"], "docs");
          assert.include(readFileSync(join(home, "t1", "serve.json"), "utf8"), "127.0.0.1");
          assert.isTrue(
            (tailscale.json["nextSteps"] as ReadonlyArray<string>).some((step) =>
              step.includes("TS_AUTHKEY"),
            ),
          );
          const cloudflare = yield* runNode(
            ["init", join(home, "c1"), "--mode", "cloudflare", "--json"],
            home,
          );
          assert.strictEqual(cloudflare.code, 0, cloudflare.stderr);
          assert.isTrue(existsSync(join(home, "c1", "wrangler.jsonc")));
          assert.isFalse(existsSync(join(home, "c1", "compose.yaml")));
          const bad = yield* runNode(
            ["init", join(home, "b1"), "--hostname", "Bad Name", "--json"],
            home,
          );
          assert.strictEqual(bad.code, 1);
          assert.isFalse(existsSync(join(home, "b1")));
        }),
      TIMEOUT,
    );

    it.effect(
      "public init makes a private signing key and a config",
      () =>
        Effect.gen(function* () {
          const home = yield* tempDir;
          const missing = yield* runNode(["public", "init", "--json"], home);
          assert.strictEqual(missing.code, 1);
          assert.include(String(missing.json["error"]), "--host");
          const made = yield* runNode(
            ["public", "init", "--host", "share.example.test", "--json"],
            home,
          );
          assert.strictEqual(made.code, 0, made.stderr);
          const config = String(made.json["config"]);
          const key = String(made.json["keyFile"]);
          assert.strictEqual(config, join(home, ".config", "pressbed-public", "config.json"));
          assert.strictEqual(mode(key), 0o600);
          assert.include(readFileSync(key, "utf8"), "PRIVATE KEY");
          assert.strictEqual(made.json["kid"], "k1");
          assert.include(readFileSync(config, "utf8"), "share.example.test");
          assert.isTrue(
            (made.json["serverEnv"] as ReadonlyArray<string>).includes(
              "PRESSBED_PUBLIC_HOST=share.example.test",
            ),
          );
          const keyBefore = readFileSync(key, "utf8");
          const again = yield* runNode(
            ["public", "init", "--host", "share.example.test", "--json"],
            home,
          );
          assert.strictEqual(again.code, 1);
          assert.include(String(again.json["error"]), "--force");
          assert.strictEqual(readFileSync(key, "utf8"), keyBefore, "the old key is kept");
          const forced = yield* runNode(
            ["public", "init", "--host", "share.example.test", "--force", "--json"],
            home,
          );
          assert.strictEqual(forced.code, 0, forced.stderr);
          assert.notStrictEqual(readFileSync(key, "utf8"), keyBefore, "--force makes a new key");
        }),
      TIMEOUT,
    );

    it.effect(
      "lints and bundles a Pressbed UI page the same way",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const head =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<meta name="tailplan-ui" content="1"><title>x</title></head><body><main>';
          putBoth(
            sides,
            "ok.html",
            `${head}<div data-slot="stat-strip"><div data-slot="stat"></div></div></main></body></html>`,
          );
          putBoth(sides, "unsafe.html", `${head}<script>x</script></main></body></html>`);
          const check = (file: string, extra: ReadonlyArray<string> = []) => [
            "ui",
            "verify",
            ...extra,
            file,
          ];
          yield* same("ui lint ok", check("ok.html"), 0);
          yield* same("ui lint json", check("ok.html", ["--json"]), 0);
          yield* same("ui lint unsafe", check("unsafe.html"), 1);
          yield* same("ui bundle", ["ui", "bundle", "ok.html"], 0);
        }),
      TIMEOUT,
    );

    // --- Regressions found in review ---------------------------------------------------------------

    /** Spawn the Node command with stdin held open, so a read that waits for end of input hangs. */
    const spawnOpen = (side: Side, args: ReadonlyArray<string>, input: string, home: string) =>
      Effect.callback<{ readonly code: number; readonly stdout: string; readonly ms: number }>(
        (resume) => {
          const started = Date.now();
          const child = spawn(
            process.execPath,
            [join(REPO, "npm", "bin", "pressbed.mjs"), ...args],
            {
              cwd: side.work,
              env: { PATH: process.env["PATH"] ?? "", HOME: home, NO_COLOR: "1" },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          const stdout: Array<Buffer> = [];
          child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
          child.on("close", (code) =>
            resume(
              Effect.succeed({
                code: code ?? -1,
                stdout: Buffer.concat(stdout).toString("utf8"),
                ms: Date.now() - started,
              }),
            ),
          );
          child.stdin.write(input);
          const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
          return Effect.sync(() => {
            clearTimeout(timer);
            child.kill("SIGKILL");
          });
        },
      );

    it.effect(
      "auth set returns after one line of a pipe, without waiting for end of input",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const home = yield* tempDir;
          const done = yield* spawnOpen(
            sides.node,
            ["auth", "set", "--base-url", sides.node.base, "--json"],
            `${TOKEN}\nignored second line\n`,
            home,
          );
          assert.strictEqual(done.code, 0, done.stdout);
          assert.isBelow(done.ms, 10_000, "the command must not wait for stdin to close");
          assert.isTrue(existsSync(join(home, ".pressbed", "credentials.json")));
        }),
      TIMEOUT,
    );

    // A real terminal: the helper runs the command on a pty, types the key and reports what the
    // terminal showed. Backspace edits the key. The key must never reach the screen.
    const PTY_DRIVER = [
      "import json, os, pty, select, subprocess, sys, time",
      "node, script, base, home, secret = sys.argv[1:6]",
      "master, slave = pty.openpty()",
      "env = {'PATH': os.environ.get('PATH', ''), 'HOME': home, 'NO_COLOR': '1'}",
      "child = subprocess.Popen([node, script, 'auth', 'set', '--base-url', base, '--json'],",
      "                         stdin=slave, stdout=subprocess.PIPE, stderr=slave, env=env)",
      "os.close(slave)",
      "seen = b''",
      "def pump(seconds):",
      "    global seen",
      "    end = time.time() + seconds",
      "    while time.time() < end:",
      "        ready, _, _ = select.select([master], [], [], 0.05)",
      "        if ready:",
      "            try:",
      "                chunk = os.read(master, 4096)",
      "            except OSError:",
      "                return",
      "            if not chunk:",
      "                return",
      "            seen += chunk",
      "        if child.poll() is not None and not ready:",
      "            return",
      "pump_until = time.time() + 10",
      "while b'API key: ' not in seen and time.time() < pump_until:",
      "    pump(0.1)",
      "started = time.time()",
      "os.write(master, b'zz\\x7f\\x7f' + secret.encode() + b'\\r')",
      "try:",
      "    child.wait(timeout=10)",
      "except subprocess.TimeoutExpired:",
      "    child.kill()",
      "pump(0.2)",
      "print(json.dumps({'code': child.returncode, 'seconds': time.time() - started,",
      "                  'screen': seen.decode('utf-8', 'replace'), 'stdout': child.stdout.read().decode()}))",
    ].join("\n");

    it.effect(
      "auth set on a terminal hides the key and returns at Enter",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const home = yield* tempDir;
          const driver = join(yield* tempDir, "pty_driver.py");
          writeFileSync(driver, PTY_DRIVER);
          const result = yield* Effect.callback<string>((resume) => {
            const child = spawn(
              PYTHON,
              [
                "-I",
                driver,
                process.execPath,
                join(REPO, "npm", "bin", "pressbed.mjs"),
                sides.node.base,
                home,
                TOKEN,
              ],
              { stdio: ["ignore", "pipe", "pipe"] },
            );
            const chunks: Array<Buffer> = [];
            child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
            child.on("close", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
            return Effect.sync(() => child.kill("SIGKILL"));
          });
          const report = Option.getOrUndefined(decodeJson(result.trim()));
          assert.isTrue(isRecord(report), `the pty driver gave: ${result}`);
          const seen = isRecord(report) ? report : {};
          assert.strictEqual(seen["code"], 0, String(seen["screen"]));
          assert.isBelow(Number(seen["seconds"]), 8, "Enter must end the read at once");
          assert.include(String(seen["screen"]), "API key: ");
          assert.notInclude(String(seen["screen"]), TOKEN, "the key was echoed");
          assert.notInclude(String(seen["screen"]), "zz", "typed text was echoed");
          assert.include(String(seen["stdout"]), "Logged in");
          assert.isTrue(existsSync(join(home, ".pressbed", "credentials.json")));
        }),
      TIMEOUT,
    );

    it.effect(
      "a lock file left by the Python client does not block the Node command",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const home = yield* tempDir;
          const shared = (side: Side) => ({
            bare: true,
            env: { HOME: home, PRESSBED_BASE_URL: side.base, PRESSBED_API_KEY: TOKEN },
          });
          const left = yield* exec(sides.python, ["auth", "set", TOKEN, "--json"], {
            ...shared(sides.python),
            stdin: "",
          });
          assert.strictEqual(left.code, 0, left.stderr);
          const out = yield* exec(sides.python, ["auth", "logout", "--json"], shared(sides.python));
          assert.strictEqual(out.code, 0, out.stderr);
          assert.isTrue(
            existsSync(join(home, ".pressbed", ".credentials.lock")),
            "the Python client leaves its lock file behind",
          );
          const started = Date.now();
          const set = yield* exec(sides.node, ["auth", "set", TOKEN, "--json"], shared(sides.node));
          assert.strictEqual(set.code, 0, set.stderr);
          const logout = yield* exec(sides.node, ["auth", "logout", "--json"], shared(sides.node));
          assert.strictEqual(logout.code, 0, logout.stderr);
          assert.isBelow(Date.now() - started, 5_000, "a stale Python lock must not delay Node");
          // The same holds for the per-source publish lock.
          putBoth(sides, "lock.md", doc("Lock check"));
          const first = yield* exec(sides.python, ["lock.md", "--json"], shared(sides.python));
          assert.strictEqual(first.code, 0, first.stderr);
          const upStart = Date.now();
          const second = yield* exec(sides.node, ["lock.md", "--json"], shared(sides.node));
          assert.strictEqual(second.code, 0, second.stderr);
          assert.isBelow(
            Date.now() - upStart,
            5_000,
            "a stale Python source lock must not delay Node",
          );
        }),
      TIMEOUT,
    );

    it.effect(
      "public init refuses symbolic links, falls back for the short host and names the right command",
      () =>
        Effect.gen(function* () {
          const home = yield* tempDir;
          const victim = join(home, "victim.txt");
          const dir = join(home, ".config", "pressbed-public");
          mkdirSync(dir, { recursive: true });
          // A dangling link: `existsSync` says no, but a write would follow it.
          symlinkSync(victim, join(dir, "signing-k1.pem"));
          for (const extra of [[], ["--force"]]) {
            const blocked = yield* runNode(
              ["public", "init", "--host", "share.example.test", ...extra, "--json"],
              home,
            );
            assert.strictEqual(blocked.code, 1, blocked.stderr);
            assert.include(String(blocked.json["error"]), "symbolic link");
            assert.isFalse(existsSync(victim), "the key must not be written through the link");
          }
          const home2 = yield* tempDir;
          const config = join(home2, "elsewhere", "config.json");
          mkdirSync(join(home2, "elsewhere"), { recursive: true });
          symlinkSync(join(home2, "target.json"), config);
          const linked = yield* runNode(
            [
              "public",
              "init",
              "--host",
              "share.example.test",
              "--config",
              config,
              "--force",
              "--json",
            ],
            home2,
          );
          assert.strictEqual(linked.code, 1, linked.stderr);
          assert.include(String(linked.json["error"]), "symbolic link");
          assert.isFalse(existsSync(join(home2, "target.json")));

          const home3 = yield* tempDir;
          const only = yield* runNode(
            ["public", "init", "--share-host", "share.example.test", "--json"],
            home3,
          );
          assert.strictEqual(only.code, 0, only.stderr);
          assert.deepStrictEqual(only.json["hosts"], {
            s: "share.example.test",
            share: "share.example.test",
          });
          assert.isTrue(String(only.json["deployCommand"]).startsWith("pressbed deploy-sandbox "));
          const text = yield* runNode(
            ["public", "init", "--host", "share.example.test", "--force"],
            home3,
          );
          assert.strictEqual(text.code, 0, text.stderr);
          assert.include(text.stdout, "\n  pressbed deploy-sandbox ");
          assert.notInclude(text.stdout, "pressbed-public deploy-sandbox");
        }),
      TIMEOUT,
    );

    /** Like `same`, but only the exit code and stdout: usage errors name the program in stderr. */
    const sameExit = (label: string, args: Args, code: number) =>
      Effect.gen(function* () {
        const sides = yield* Sides;
        const { pair } = yield* runBoth(sides, args);
        assert.strictEqual(pair.python.code, code, `${label}: python exit\n${pair.python.stderr}`);
        assert.strictEqual(pair.node.code, code, `${label}: node exit\n${pair.node.stderr}`);
      });

    it.effect(
      "ui init and ui verify match the Python command",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          yield* same("ui init", ["ui", "init", "plan.html", "--json"], 0);
          yield* same(
            "ui init with options",
            [
              "ui",
              "init",
              "dark.html",
              "--accent",
              "cobalt",
              "--mode",
              "dark",
              "--title",
              "Q & A <1>",
              "--json",
            ],
            0,
          );
          yield* same(
            "ui init seed",
            ["ui", "init", "seed.html", "--seed", "#2563EB", "--json"],
            0,
          );
          yield* same("ui init to stdout", ["ui", "init", "-", "--surface", "slate"], 0);
          yield* same("ui init to stdout json", ["ui", "init", "-", "--json"], 0);
          const written = [sides.python, sides.node].map((side) =>
            ["plan.html", "dark.html", "seed.html"].map((name) =>
              readFileSync(join(side.work, name), "utf8"),
            ),
          );
          assert.deepStrictEqual(written[1], written[0]);
          assert.include(written[1]?.[1] ?? "", 'data-ui-mode="dark"');
          assert.include(written[1]?.[1] ?? "", "Q &amp; A &lt;1&gt;");
          yield* same("ui init refuses to replace", ["ui", "init", "plan.html", "--json"], 1);
          yield* same("ui init force", ["ui", "init", "plan.html", "--force", "--json"], 0);
          yield* sameExit(
            "ui init theme and surface",
            ["ui", "init", "x.html", "--theme", "graphite", "--surface", "slate"],
            2,
          );
          yield* sameExit("ui init bad seed", ["ui", "init", "x.html", "--seed", "blue"], 2);
          const startVerify = yield* same(
            "ui verify starter",
            ["ui", "verify", "plan.html", "--json"],
            0,
          );
          assert.strictEqual(startVerify.node.json !== undefined, true);
          yield* same("ui verify starter strict", ["ui", "verify", "plan.html", "--strict"], 0);
          yield* sameExit("ui verify missing", ["ui", "verify", "missing.html"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "offline check rejects reserved page names with or without .html",
      () =>
        Effect.gen(function* () {
          const sides = yield* Sides;
          const page = "<!doctype html><title>x</title><body><p>hi</p></body>";
          for (const name of [
            "index.html",
            "api.html",
            "share.html",
            "raw.html",
            "V/sub.html",
            "v.html",
          ])
            putBoth(sides, join("site", name), page);
          const { pair, seen } = yield* runBoth(sides, ["check", "site", "--json"]);
          assert.deepStrictEqual(seen[1], seen[0], "node differs from python");
          const text = JSON.stringify(pair.node.json);
          for (const name of ["api.html", "share.html", "raw.html", "V/sub.html", "v.html"])
            assert.include(text, `Page path \\"${name}\\" uses the reserved name`);
          assert.notInclude(text, 'Page path \\"index.html\\"');
        }),
      TIMEOUT,
    );
  });
});
