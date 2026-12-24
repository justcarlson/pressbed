/**
 * Black-box contract of the bundled `pressbed` command: `node npm/bin/pressbed.mjs` runs as a real
 * subprocess against a real Pressbed server. Every step checks its exit code, then holds the
 * scrubbed exit code, stdout (parsed as JSON when it is JSON) and stderr against the contract
 * recorded in `golden/cli.json`. Side effects are checked through the server (list, history,
 * download) and through the files in `HOME`. See `support/cli.ts` to accept an intended change.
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
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { csrfOf, firstCookie, send } from "../../server/test/support/blackbox.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import {
  BIN,
  Cli,
  cliLayer,
  exec,
  field,
  isRecord,
  observe,
  pin,
  put,
  TOKEN,
} from "./support/cli.ts";
import type { RunOptions, Side } from "./support/cli.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const TIMEOUT = { timeout: 120_000 };

const doc = (title: string, body = "Body text."): string => `# ${title}\n\n${body}\n`;

/** One step of a test: run the command, require the exit code, and pin the scrubbed output. */
const steps = (scope: string) => {
  const step = (
    label: string,
    args: ReadonlyArray<string>,
    code: number,
    options: RunOptions = {},
  ) =>
    Effect.gen(function* () {
      const side = yield* Cli;
      const out = yield* exec(side, args, options);
      const [result, seen] = observe(side, out);
      assert.strictEqual(result.code, code, `${label}: exit\n${out.stdout}\n${out.stderr}`);
      pin(`${scope}/${label}`, seen);
      return result;
    });
  /** Like `step`, but pins only the exit code: usage errors name the program in stderr. */
  const exit = (label: string, args: ReadonlyArray<string>, code: number) =>
    Effect.gen(function* () {
      const side = yield* Cli;
      const out = yield* exec(side, args, {});
      assert.strictEqual(out.code, code, `${label}: exit\n${out.stderr}`);
    });
  return { step, exit };
};

describe("cli contract", () => {
  it.layer(cliLayer, { timeout: 120_000 })("node pressbed.mjs against a real server", (it) => {
    it.effect("renders charts offline from files and stdin and rejects invalid JSON", () =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const stdin = JSON.stringify({
          id: "rate",
          title: "Rate",
          data: [{ id: "one", label: "Jan", y: 2 }],
          marks: [{ type: "dot" }],
        });
        put(side, "rate.json", stdin);
        const fragment = yield* exec(side, ["ui", "chart", "-", "--json"], { stdin, bare: true });
        assert.strictEqual(fragment.code, 0);
        assert.include(fragment.stdout, "data-viz-companion");
        const page = yield* exec(
          side,
          [
            "ui",
            "chart",
            "rate.json",
            "--page",
            "--pack",
            "grid",
            "--archetype",
            "spec",
            "-o",
            "rate.html",
          ],
          { bare: true },
        );
        assert.strictEqual(page.code, 0);
        assert.include(readFileSync(join(side.work, "rate.html"), "utf8"), "pb-plot");
        const check = yield* exec(side, ["ui", "verify", "rate.html", "--strict"], { bare: true });
        assert.strictEqual(check.code, 0);
        const invalid = yield* exec(side, ["ui", "chart", "-"], { stdin: "{", bare: true });
        assert.strictEqual(invalid.code, 2);
        assert.include(invalid.stderr, "Invalid plot spec");
      }),
    );
    it.effect(
      "prints the version and rejects bad options",
      () =>
        Effect.gen(function* () {
          const { step } = steps("version");
          const version = yield* step("version", ["--version"], 0);
          assert.strictEqual(version.stdout, "pressbed 0.13.0\n");
          yield* step("unknown option", ["--no-such-option"], 2, { bare: true });
          yield* step("unknown option json", ["--json", "--no-such-option"], 2, { bare: true });
          yield* step("bad mode", ["x.md", "--mode", "loud", "--json"], 2, { bare: true });
          yield* step("new and slug", ["x.md", "--new", "--slug", "a", "--json"], 2, {
            bare: true,
          });
          yield* step("bad slug", ["x.md", "--slug", "Bad Slug!", "--json"], 2, { bare: true });
          yield* step("missing file", ["missing.md", "--json"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "uploads, updates and lists a markdown file with the contract envelopes",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("markdown");
          put(side, "plan.md", doc("Plan", "First version."));
          const first = yield* step(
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
          assert.strictEqual(field(first, "publicUrl").endsWith("/d/parity-plan"), true);
          put(side, "plan.md", doc("Plan", "Second version."));
          const second = yield* step("update", ["plan.md", "--json", "--slug", "parity-plan"], 0);
          assert.strictEqual(field(second, "draftId"), field(first, "draftId"));
          yield* step("list", ["list", "--json"], 0);
          yield* step("list by tag", ["list", "--json", "--tag", "alpha"], 0);
          yield* step("list favorites", ["list", "--json", "--view", "favorites"], 0);
          yield* step("list search", ["list", "--json", "--q", "plan", "--sort", "title"], 0);
          yield* step("list text", ["list"], 0);
          yield* step("history", ["history", field(first, "draftId"), "--json"], 0);
          yield* step("history text", ["history", field(first, "draftId")], 0);
        }),
      TIMEOUT,
    );

    it.effect(
      "uploads text, html, a folder, files-json and metadata",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("upload");
          put(side, "note.txt", "Just a note.\nTwo lines.\n");
          yield* step("text", ["note.txt", "--json", "--slug", "parity-note"], 0);
          const html =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            "<title>Page</title></head><body><main><h1>Page</h1></main></body></html>";
          put(side, "page.html", html);
          yield* step("html", ["page.html", "--json", "--slug", "parity-page"], 0);
          put(side, "site/index.html", html.replace("Page", "Site home"));
          put(
            side,
            "site/about.html",
            html.replace("<title>Page", "<title>About").replace("<h1>Page", "<h1>About"),
          );
          put(side, "site/style.css", "body { color: #123456; }\n");
          yield* step("folder", ["site", "--json", "--slug", "parity-site"], 0);
          put(
            side,
            "files.json",
            `[{"path":"index.html","html":${JSON.stringify(html)}},{"path":"more.html","html":${JSON.stringify(html.replace("Page", "More"))}}]`,
          );
          yield* step(
            "files-json",
            ["--files-json", "files.json", "--json", "--slug", "parity-multi"],
            0,
          );
          yield* step(
            "file and files-json",
            ["note.txt", "--files-json", "files.json", "--json"],
            2,
          );
          put(
            side,
            "meta.json",
            '{"repoHost":"github.com","repoOrg":"justcarlson","repoName":"pressbed","branch":"main"}',
          );
          yield* step(
            "metadata",
            ["note.txt", "--json", "--slug", "parity-meta", "--metadata-file", "meta.json"],
            0,
          );
          yield* step("new draft", ["note.txt", "--json", "--new"], 0);
          yield* step("explicit subcommand", ["upload", "note.txt", "--json", "--new"], 0);
          yield* step("empty folder", ["empty-folder", "--json"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "targets a draft by id and keeps the same draft",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("target");
          put(side, "a.md", doc("Alpha"));
          const made = yield* step("create", ["a.md", "--json", "--slug", "parity-draft"], 0);
          put(side, "a.md", doc("Alpha", "Changed."));
          const again = yield* step(
            "by draft id",
            ["a.md", "--json", "--draft", field(made, "draftId")],
            0,
          );
          assert.strictEqual(field(again, "draftId"), field(made, "draftId"));
          yield* step("both draft and new", ["a.md", "--json", "--draft", "x", "--new"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "manages favorites, archive, tags, disable and delete",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("manage");
          put(side, "m.md", doc("Managed"));
          const made = yield* step("create", ["m.md", "--json", "--slug", "parity-managed"], 0);
          const id = field(made, "draftId");
          yield* step("favorite", ["favorite", id, "--json"], 0);
          yield* step("unfavorite", ["unfavorite", id, "--json"], 0);
          yield* step("archive", ["archive", id, "--json"], 0);
          yield* step("list archived", ["list", "--json", "--archived"], 0);
          yield* step("unarchive", ["unarchive", id, "--json"], 0);
          yield* step("tag add", ["tag", id, "+red", "+blue", "--json"], 0);
          yield* step("tag remove", ["tag", id, "-red", "--json"], 0);
          yield* step("tag set", ["tag", id, "--set", "one,two", "--json"], 0);
          yield* step("tag option add", ["tag", id, "--add", "three", "--json"], 0);
          yield* step("tag bad", ["tag", id, "--add", "Bad Tag!", "--json"], 1);
          yield* step("disable", ["disable", id, "--reason", "paused", "--json"], 0);
          yield* step("enable", ["enable", id, "--json"], 0);
          yield* step("delete", ["delete", id, "--json"], 0);
          yield* step("delete again", ["delete", id, "--json"], 1);
          yield* step("favorite missing", ["favorite", "nodraft0000", "--json"], 1);
        }),
      TIMEOUT,
    );

    it.effect(
      "shares a draft with grants and revokes them",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("share");
          put(side, "s.md", doc("Shared"));
          const made = yield* step("create", ["s.md", "--json", "--slug", "parity-shared"], 0);
          const id = field(made, "draftId");
          yield* step("share visibility", ["share", id, "--visibility", "workspace", "--json"], 0);
          yield* step(
            "share grant",
            ["share", id, "--grant-email", "reader@example.test", "--role", "viewer", "--json"],
            0,
          );
          yield* step("share show", ["share", id, "--json"], 0);
          yield* step(
            "share revoke",
            ["share", id, "--revoke-email", "reader@example.test", "--json"],
            0,
          );
          yield* step(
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
      "checks, downloads and prints source",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("check");
          put(side, "c.md", doc("Checked", "Some **bold** text."));
          yield* step("check ok", ["check", "c.md", "--json"], 0);
          yield* step("check text", ["check", "c.md"], 0);
          put(side, "bad.html", "<!doctype html><title>x</title><body><script>1</script></body>");
          yield* step("check flagged", ["check", "bad.html", "--json"], 0);
          const made = yield* step("create", ["c.md", "--json", "--slug", "parity-check"], 0);
          const id = field(made, "draftId");
          yield* step("print source", ["download", id, "--print-source"], 0);
          yield* step("print source json", ["download", id, "--print-source", "--json"], 0);
          yield* step("download", ["download", id, "--json"], 0);
          const files = readdirSync(side.work)
            .filter((name) => name.endsWith(".md") && name !== "c.md")
            .map((name) => readFileSync(join(side.work, name), "utf8"));
          pin("check/downloaded files", files);
          assert.isAbove(files.length, 0);
          yield* step("download again picks a new name", ["download", id, "--json"], 0);
        }),
      TIMEOUT,
    );

    it.effect(
      "lists themes and typography and reports who is signed in",
      () =>
        Effect.gen(function* () {
          const { step } = steps("themes");
          yield* step("themes", ["themes", "--json"], 0);
          yield* step("themes text", ["themes"], 0);
          yield* step("typography", ["typography", "--json"], 0);
          yield* step("whoami", ["whoami", "--json"], 0);
          yield* step("whoami text", ["whoami"], 0);
        }),
      TIMEOUT,
    );

    it.effect(
      "saves, uses and removes a key, and keeps the file private",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("auth");
          const bare = { bare: true } satisfies RunOptions;
          yield* step("no key", ["whoami", "--json"], 1, {
            ...bare,
            env: { PRESSBED_BASE_URL: null },
          });
          yield* step(
            "auth set from stdin",
            ["auth", "set", "--base-url", side.base, "--json"],
            0,
            {
              ...bare,
              stdin: `${TOKEN}\n`,
            },
          );
          const path = join(side.home, ".pressbed", "credentials.json");
          const file = {
            exists: existsSync(path),
            mode: existsSync(path) ? statSync(path).mode & 0o777 : 0,
          };
          pin("auth/credentials file", file);
          assert.strictEqual(file.mode, 0o600);
          yield* step(
            "whoami from saved key",
            ["whoami", "--base-url", side.base, "--json"],
            0,
            bare,
          );
          yield* step("whoami from saved default", ["whoami", "--json"], 0, bare);
          yield* step(
            "auth logout",
            ["auth", "logout", "--base-url", side.base, "--json"],
            0,
            bare,
          );
          yield* step("whoami after logout", ["whoami", "--json"], 1, bare);
        }),
      TIMEOUT,
    );

    it.effect(
      "creates, lists and revokes keys",
      () =>
        Effect.gen(function* () {
          const { step } = steps("keys");
          const made = yield* step("create", ["keys", "create", "parity-key", "--json"], 0);
          yield* step("list", ["keys", "list", "--json"], 0);
          yield* step("list text", ["keys", "list"], 0);
          const record = isRecord(made.json) ? made.json["apiKey"] : undefined;
          const key = isRecord(record) ? record["id"] : "";
          const id = typeof key === "string" ? key : "";
          yield* step("revoke", ["keys", "revoke", id, "--json"], 0);
          yield* step("revoke again", ["keys", "revoke", id, "--json"], 1);
        }),
      TIMEOUT,
    );

    it.effect(
      "reads the legacy ~/.tailplan config and the TAILPLAN_* names",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("legacy");
          // The legacy names alone still work, and they warn once.
          yield* step("legacy env names", ["whoami", "--json", "--base-url", side.base], 0, {
            bare: true,
            env: { TAILPLAN_API_KEY: TOKEN },
          });
          yield* step("conflicting names", ["whoami", "--json"], 1, {
            env: { TAILPLAN_API_KEY: "another-key-0123456789" },
          });
          // A legacy config folder is read when the new one is absent.
          // A fresh home holds only the old folder, so the old folder is the one that is read.
          const oldHome = yield* tempDir;
          const folder = join(oldHome, ".tailplan");
          mkdirSync(folder, { recursive: true });
          writeFileSync(join(folder, "token"), `${TOKEN}\n`, { mode: 0o600 });
          yield* step("legacy config folder", ["whoami", "--json"], 0, {
            env: { HOME: oldHome, PRESSBED_API_KEY: null },
          });
          // The old folder is not rewritten into the new one.
          assert.strictEqual(existsSync(join(oldHome, ".pressbed")), false);
        }),
      TIMEOUT,
    );

    it.effect(
      "connects with a one-time code",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("connect");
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
          const connected = yield* step(
            "connect --code",
            [
              "connect",
              side.base,
              "--code",
              code,
              "--allow-insecure-http",
              "--client-name",
              "parity",
              "--json",
            ],
            0,
            { bare: true },
          );
          const tree = {
            skill: existsSync(join(side.home, ".agents", "skills", "pressbed", "SKILL.md")),
            credentials: existsSync(join(side.home, ".pressbed", "credentials.json")),
          };
          pin("connect/installed files", tree);
          assert.strictEqual(tree.credentials, true);
          assert.strictEqual(tree.skill, true);
          assert.strictEqual(
            JSON.stringify(connected.json).includes(TOKEN),
            false,
            "the key must not be printed",
          );
          yield* step("whoami with the connected key", ["whoami", "--json"], 0, { bare: true });
          yield* step(
            "connect with a used code",
            ["connect", side.base, "--code", code, "--allow-insecure-http", "--json"],
            1,
            { bare: true },
          );
        }),
      TIMEOUT,
    );

    it.effect(
      "installs the skill files",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("skill");
          const target = join(side.work, "skills-out");
          yield* step(
            "skill install into a folder",
            ["skill", "install", "--dir", target, "--json"],
            0,
          );
          pin(
            "skill/folder digest",
            createHash("sha256")
              .update(readFileSync(join(target, "pressbed", "SKILL.md")))
              .digest("hex"),
          );
          yield* step("skill install to home", ["skill", "install", "--json"], 0);
          pin(
            "skill/home has skill",
            existsSync(join(side.home, ".agents", "skills", "pressbed", "SKILL.md")),
          );
        }),
      TIMEOUT,
    );

    // The commands below have no recorded contract: their output holds paths and secrets that
    // differ on every run, so each test asserts the values that matter.
    const runNode = (args: ReadonlyArray<string>, home: string, stdin?: string) =>
      Effect.gen(function* () {
        const side = yield* Cli;
        const out = yield* exec(side, args, {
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
      "lints and bundles a Pressbed UI page",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step } = steps("ui-bundle");
          const head =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<meta name="tailplan-ui" content="1"><title>x</title></head><body><main>';
          put(
            side,
            "ok.html",
            `${head}<div data-slot="stat-strip"><div data-slot="stat"></div></div></main></body></html>`,
          );
          put(side, "unsafe.html", `${head}<script>x</script></main></body></html>`);
          const check = (file: string, extra: ReadonlyArray<string> = []) => [
            "ui",
            "verify",
            ...extra,
            file,
          ];
          yield* step("ui lint ok", check("ok.html"), 0);
          yield* step("ui lint json", check("ok.html", ["--json"]), 0);
          yield* step("ui lint unsafe", check("unsafe.html"), 1);
          yield* step("ui bundle", ["ui", "bundle", "ok.html"], 0);
        }),
      TIMEOUT,
    );

    // --- Regressions found in review ---------------------------------------------------------------

    /** Spawn the command with stdin held open, so a read that waits for end of input hangs. */
    const spawnOpen = (side: Side, args: ReadonlyArray<string>, input: string, home: string) =>
      Effect.callback<{ readonly code: number; readonly stdout: string; readonly ms: number }>(
        (resume) => {
          const started = Date.now();
          const child = spawn(process.execPath, [BIN, ...args], {
            cwd: side.work,
            env: { PATH: process.env["PATH"] ?? "", HOME: home, NO_COLOR: "1" },
            stdio: ["pipe", "pipe", "pipe"],
          });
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
          const side = yield* Cli;
          const home = yield* tempDir;
          const done = yield* spawnOpen(
            side,
            ["auth", "set", "--base-url", side.base, "--json"],
            `${TOKEN}\nignored second line\n`,
            home,
          );
          assert.strictEqual(done.code, 0, done.stdout);
          assert.isBelow(done.ms, 10_000, "the command must not wait for stdin to close");
          assert.isTrue(existsSync(join(home, ".pressbed", "credentials.json")));
        }),
      TIMEOUT,
    );

    // A real terminal: `script` (util-linux, in the base image of every CI runner) runs the
    // command on a pty. The test waits for the prompt, types the key and reports what the
    // terminal showed. Backspace edits the key. The key must never reach the screen.
    const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

    const onTerminal = (side: Side, home: string) =>
      Effect.callback<{
        readonly code: number | null;
        readonly screen: string;
        readonly ms: number;
      }>((resume) => {
        const command = [process.execPath, BIN, "auth", "set", "--base-url", side.base, "--json"]
          .map(shellQuote)
          .join(" ");
        const child = spawn("script", ["--quiet", "--return", "--command", command, "/dev/null"], {
          cwd: side.work,
          env: { PATH: process.env["PATH"] ?? "", HOME: home, NO_COLOR: "1", TERM: "dumb" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let screen = "";
        let typedAt = 0;
        const typed = (): void => {
          if (typedAt !== 0 || !screen.includes("API key: ")) return;
          typedAt = Date.now();
          child.stdin.write(`zz\x7f\x7f${TOKEN}\r`);
        };
        child.stdout.on("data", (chunk: Buffer) => {
          screen += chunk.toString("utf8");
          typed();
        });
        child.stdin.on("error", () => undefined);
        child.on("close", (code) =>
          resume(
            Effect.succeed({
              code,
              screen,
              ms: typedAt === 0 ? -1 : Date.now() - typedAt,
            }),
          ),
        );
        const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
        return Effect.sync(() => {
          clearTimeout(timer);
          child.kill("SIGKILL");
        });
      });

    it.effect(
      "auth set on a terminal hides the key and returns at Enter",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const home = yield* tempDir;
          const seen = yield* onTerminal(side, home);
          assert.strictEqual(seen.code, 0, seen.screen);
          assert.isAbove(seen.ms, -1, `the prompt never appeared: ${seen.screen}`);
          assert.isBelow(seen.ms, 8_000, "Enter must end the read at once");
          assert.include(seen.screen, "API key: ");
          assert.notInclude(seen.screen, TOKEN, "the key was echoed");
          assert.notInclude(seen.screen, "zz", "typed text was echoed");
          assert.include(seen.screen, "Logged in");
          assert.isTrue(existsSync(join(home, ".pressbed", "credentials.json")));
        }),
      TIMEOUT,
    );

    it.effect(
      "a lock file left by the legacy client does not block the command",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const home = yield* tempDir;
          const options = {
            bare: true,
            env: { HOME: home, PRESSBED_BASE_URL: side.base, PRESSBED_API_KEY: TOKEN },
          } satisfies RunOptions;
          // The legacy Python client left empty `flock` files behind. They have no content and
          // nothing holds them, but they are old, so they must never delay this command.
          const state = join(home, ".pressbed");
          mkdirSync(state, { recursive: true, mode: 0o700 });
          writeFileSync(join(state, ".credentials.lock"), "", { mode: 0o600 });
          put(side, "lock.md", doc("Lock check"));
          const digest = createHash("sha256")
            .update(realpathSync(join(side.work, "lock.md")), "utf8")
            .digest("hex");
          const sourceLock = join(state, `.source-${digest}.lock`);
          writeFileSync(sourceLock, "", { mode: 0o600 });
          assert.isTrue(existsSync(join(state, ".credentials.lock")));
          const started = Date.now();
          const set = yield* exec(side, ["auth", "set", TOKEN, "--json"], options);
          assert.strictEqual(set.code, 0, set.stderr);
          const logout = yield* exec(side, ["auth", "logout", "--json"], options);
          assert.strictEqual(logout.code, 0, logout.stderr);
          assert.isBelow(Date.now() - started, 5_000, "a stale credentials lock must not delay");
          // The same holds for the per-source publish lock.
          const upStart = Date.now();
          const publish = yield* exec(side, ["lock.md", "--json"], options);
          assert.strictEqual(publish.code, 0, publish.stderr);
          assert.isBelow(Date.now() - upStart, 5_000, "a stale source lock must not delay");
          assert.isTrue(existsSync(sourceLock), "the command leaves the legacy lock alone");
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

    it.effect(
      "ui init and ui verify write and check starter pages",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const { step, exit } = steps("ui");
          yield* step("ui init", ["ui", "init", "plan.html", "--json"], 0);
          yield* step(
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
          yield* step(
            "ui init seed",
            ["ui", "init", "seed.html", "--seed", "#2563EB", "--json"],
            0,
          );
          yield* step("ui init to stdout", ["ui", "init", "-", "--surface", "slate"], 0);
          yield* step("ui init to stdout json", ["ui", "init", "-", "--json"], 0);
          const written = ["plan.html", "dark.html", "seed.html"].map((name) =>
            readFileSync(join(side.work, name), "utf8"),
          );
          pin("ui/written pages", written);
          assert.include(written[1] ?? "", 'data-ui-mode="dark"');
          assert.include(written[1] ?? "", "Q &amp; A &lt;1&gt;");
          yield* step("ui init refuses to replace", ["ui", "init", "plan.html", "--json"], 1);
          yield* step("ui init force", ["ui", "init", "plan.html", "--force", "--json"], 0);
          yield* exit(
            "ui init theme and surface",
            ["ui", "init", "x.html", "--theme", "graphite", "--surface", "slate"],
            2,
          );
          yield* exit("ui init bad seed", ["ui", "init", "x.html", "--seed", "blue"], 2);
          const startVerify = yield* step(
            "ui verify starter",
            ["ui", "verify", "plan.html", "--json"],
            0,
          );
          assert.strictEqual(startVerify.json !== undefined, true);
          yield* step("ui verify starter strict", ["ui", "verify", "plan.html", "--strict"], 0);
          yield* exit("ui verify missing", ["ui", "verify", "missing.html"], 2);
        }),
      TIMEOUT,
    );

    it.effect(
      "offline check rejects reserved page names with or without .html",
      () =>
        Effect.gen(function* () {
          const side = yield* Cli;
          const page = "<!doctype html><title>x</title><body><p>hi</p></body>";
          for (const name of [
            "index.html",
            "api.html",
            "share.html",
            "raw.html",
            "V/sub.html",
            "v.html",
          ])
            put(side, join("site", name), page);
          const out = yield* exec(side, ["check", "site", "--json"], {});
          const [result, seen] = observe(side, out);
          pin("reserved/check site", seen);
          const text = JSON.stringify(result.json);
          for (const name of ["api.html", "share.html", "raw.html", "V/sub.html", "v.html"])
            assert.include(text, `Page path \\"${name}\\" uses the reserved name`);
          assert.notInclude(text, 'Page path \\"index.html\\"');
        }),
      TIMEOUT,
    );
  });
});
