/* oxlint-disable executor/no-try-catch-or-throw -- node fs boundary: a failed config write is one failure */
/**
 * `pressbed public init` sets up public sharing on the operator's machine: it makes an Ed25519
 * signing key, writes a private `config.json` and prints the server settings and the next command.
 * It needs no Cloudflare token. Options have guided defaults, so only `--host` is needed.
 */
import { Effect, Schema } from "effect";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { generateEd25519KeyPair } from "@pressbed/public-share/crypto";
import { Host, Kid, SandboxOrigin } from "@pressbed/public-share/schema";
import { flag, isParsed, one, parseArgv } from "./args.ts";
import type { ArgSpec } from "./args.ts";
import { atomicWrite, attempt, envVar, shellQuote, stateJson } from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { emitJson, fail, report, usageError } from "./connect.ts";
import { expandUser } from "./upload.ts";

const SPEC: ArgSpec = {
  opts: [
    { names: ["--host"], kind: "one" },
    { names: ["--share-host"], kind: "one" },
    { names: ["--s-host"], kind: "one" },
    { names: ["--cf-account-id"], kind: "one" },
    { names: ["--cf-project"], kind: "one" },
    { names: ["--cf-token-file"], kind: "one" },
    { names: ["--sandbox-origin"], kind: "one" },
    { names: ["--kid"], kind: "one" },
    { names: ["--config"], kind: "one" },
    { names: ["--force"], kind: "flag" },
    { names: ["--json"], kind: "flag" },
  ],
};

const HELP =
  "usage: pressbed public init [-h] [--host HOST] [--share-host HOST] [--s-host HOST] [--cf-account-id ID] [--cf-project NAME] [--cf-token-file PATH] [--sandbox-origin ORIGIN] [--kid ID] [--config PATH] [--force] [--json]\n";

const isHost = Schema.is(Host);
const isKid = Schema.is(Kid);
const isSandbox = Schema.is(SandboxOrigin);

const defaultConfigPath = (ctx: Ctx): string => {
  const xdg = ctx.env["XDG_CONFIG_HOME"];
  const root = xdg !== undefined && xdg !== "" ? xdg : join(ctx.home, ".config");
  return join(root, "pressbed-public", "config.json");
};

const DEFAULT_PROJECT = "pressbed-share";
const DEFAULT_TOKEN_FILE = "/run/secrets/cf_pages_token";
const DEFAULT_KEY_FILE = "/run/secrets/public_signing_key";

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

const publicInit = (ctx: Ctx, args: Parameters<typeof one>[0]): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    const hostFlag = one(args, "host") ?? (yield* envVar(ctx, "PUBLIC_HOST"));
    const share = (one(args, "share-host") ?? hostFlag).trim().toLowerCase();
    const short = (one(args, "s-host") ?? (hostFlag === "" ? share : hostFlag))
      .trim()
      .toLowerCase();
    if (share === "")
      return yield* fail("Give the share host: pressbed public init --host share.example.com");
    for (const host of [share, short])
      if (!isHost(host)) return yield* fail(`The host ${host} is not a valid host name.`);
    const kid = one(args, "kid") ?? "k1";
    if (!isKid(kid)) return yield* fail("The key id is not valid.");
    const sandbox = one(args, "sandbox-origin");
    if (sandbox !== undefined && !isSandbox(sandbox))
      return yield* fail(
        "The sandbox origin must be an https origin, such as https://pressbed-sandbox.pages.dev.",
      );
    const accountId = one(args, "cf-account-id") ?? "";
    const project = one(args, "cf-project") ?? DEFAULT_PROJECT;
    const tokenFile = one(args, "cf-token-file") ?? DEFAULT_TOKEN_FILE;

    const configPath = resolve(
      ctx.cwd,
      expandUser(ctx, one(args, "config") ?? defaultConfigPath(ctx)),
    );
    const dir = dirname(configPath);
    const keyFile = join(dir, `signing-${kid}.pem`);
    for (const path of [configPath, keyFile])
      if (isLink(path))
        return yield* fail(
          `${path} is a symbolic link. Remove it first; pressbed will not write through it.`,
        );
    if ((existsSync(configPath) || existsSync(keyFile)) && !flag(args, "force"))
      return yield* fail(
        `${existsSync(configPath) ? configPath : keyFile} already exists. Pass --force to replace the config and make a new key.`,
      );

    const pair = yield* generateEd25519KeyPair(kid).pipe(
      Effect.mapError(() => fail("Ed25519 key generation failed.")),
    );
    const config = {
      hosts: { s: short, share },
      ...(sandbox === undefined ? {} : { sandboxOrigin: sandbox }),
      publicKeys: [{ kid, publicKey: pair.publicKey }],
      signing: { kid, keyFile },
      ...(accountId === "" ? {} : { cloudflare: { accountId, project } }),
    };
    yield* attempt(
      () => {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        // The key is private: it is born 0600 in a temp file and renamed into place.
        atomicWrite(keyFile, pair.privateKeyPem, 0o600);
        atomicWrite(configPath, stateJson(config), 0o600);
      },
      () => fail("Could not write the config. Check the folder permissions."),
    );

    const serverEnv = [
      `PRESSBED_PUBLIC_HOST=${share}`,
      ...(short === share ? [] : [`PRESSBED_PUBLIC_HOST_S=${short}`]),
      `PRESSBED_PUBLIC_CF_ACCOUNT_ID=${accountId === "" ? "<account id>" : accountId}`,
      `PRESSBED_PUBLIC_CF_PROJECT=${project}`,
      `PRESSBED_PUBLIC_CF_TOKEN_FILE=${tokenFile}`,
      `PRESSBED_PUBLIC_SIGNING_KEY_FILE=${DEFAULT_KEY_FILE}`,
      `PRESSBED_PUBLIC_SIGNING_KID=${kid}`,
      ...(sandbox === undefined ? [] : [`PRESSBED_PUBLIC_SANDBOX_ORIGIN=${sandbox}`]),
    ];
    const deploy = `pressbed deploy-sandbox ${shellQuote(`${project}-sandbox`)} --config ${shellQuote(configPath)}`;
    if (flag(args, "json")) {
      emitJson(ctx, {
        ok: true,
        config: configPath,
        keyFile,
        kid,
        publicKey: pair.publicKey,
        hosts: config.hosts,
        serverEnv,
        deployCommand: deploy,
      });
      return 0;
    }
    ctx.out(`Wrote ${configPath} (mode 0600)\n`);
    ctx.out(`Signing key: ${keyFile} (mode 0600). Keep it private. Mount it into the server.\n`);
    ctx.out("\nServer settings for the Pressbed container:\n");
    for (const line of serverEnv) ctx.out(`  ${line}\n`);
    ctx.out(
      "\nPut the Cloudflare Pages token in the token file, and CLOUDFLARE_API_TOKEN in your shell for the command below.\n",
    );
    ctx.out("\nThen deploy the sandbox runner:\n");
    ctx.out(`  ${deploy}\n`);
    ctx.out("Set PRESSBED_PUBLIC_SANDBOX_ORIGIN to the origin that it prints.\n");
    return 0;
  });

export const publicInitMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const prog = "pressbed public init";
  const parsed = parseArgv(argv, SPEC);
  if (!isParsed(parsed)) return Effect.succeed(usageError(ctx, prog, parsed));
  if (flag(parsed, "help")) {
    ctx.out(HELP);
    return Effect.succeed(0);
  }
  return publicInit(ctx, parsed).pipe(
    Effect.catch((problem) => Effect.succeed(report(ctx, prog, flag(parsed, "json"), problem))),
  );
};
