/* oxlint-disable executor/no-try-catch-or-throw -- node fs boundary: a failed scaffold write is one failure */
/**
 * `pressbed init [dir] [--mode local|proxy|tailscale|cloudflare]` writes a hardened self-host
 * scaffold. The templates live in this file, so it works from an empty folder.
 */
import { Effect } from "effect";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { flag, isParsed, one, parseArgv } from "./args.ts";
import type { ArgSpec } from "./args.ts";
import { atomicWrite, attempt, parseHttpUrl, isStr, shellQuote, tokenUrlsafe } from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { emitJson, fail, report, usageError } from "./connect.ts";
import { expandUser } from "./upload.ts";

export const INIT_MODES = ["local", "proxy", "tailscale", "cloudflare"] as const;
export type InitMode = (typeof INIT_MODES)[number];

const DEFAULT_IMAGE = "ghcr.io/justcarlson/pressbed:latest";
const DEFAULT_DIR = "pressbed";
const TS_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const OWNER_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/u;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/u;
const LOCAL_URL = "http://127.0.0.1:9127";

// --- Templates -----------------------------------------------------------------------------------

const hardened = (extraTmpfs = ""): string => `    read_only: true
    tmpfs:
      - /tmp:size=16m,mode=1777
${extraTmpfs}    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
`;

const LOCAL_COMPOSE = `# Pressbed on this machine: one hardened container, no prerequisites.
# Created by \`pressbed init --mode local\`. Pressbed listens on http://127.0.0.1:9127.
# The token comes from .env (PRESSBED_TOKEN). Run \`docker compose up -d\`.
name: pressbed

services:
  pressbed:
    image: @@IMAGE@@
    restart: unless-stopped
    init: true
    user: "10001:10001"
    environment:
      PRESSBED_BASE_URL: "${LOCAL_URL}"
      PRESSBED_TOKEN: \${PRESSBED_TOKEN:-}
    ports:
      - "127.0.0.1:9127:9127"
    volumes:
      - pressbed-data:/var/lib/tailplan
${hardened()}
volumes:
  pressbed-data:
`;

const PROXY_COMPOSE = `# Pressbed behind your own HTTPS reverse proxy: one hardened container on 127.0.0.1:9127.
# Created by \`pressbed init --mode proxy\`. Point the proxy at http://127.0.0.1:9127 (see Caddyfile).
# Set PRESSBED_BASE_URL in .env to the public HTTPS URL, then run \`docker compose up -d\`.
name: pressbed

services:
  pressbed:
    image: @@IMAGE@@
    restart: unless-stopped
    init: true
    environment:
      PRESSBED_PORT: 9127
      PRESSBED_DATA_DIR: /var/lib/tailplan
      PRESSBED_TOKEN_FILE: /run/secrets/pressbed_upload_token
      PRESSBED_SESSION_SECRET_FILE: /run/secrets/pressbed_session_secret
      PRESSBED_AUTH_MODES: api_key
      PRESSBED_BASE_URL: \${PRESSBED_BASE_URL}
      PRESSBED_OWNER_LOGIN: \${PRESSBED_OWNER_LOGIN:-}
    ports:
      - "127.0.0.1:9127:9127"
    volumes:
      - pressbed-data:/var/lib/tailplan
    secrets:
      - pressbed_upload_token
      - pressbed_session_secret
${hardened("      - /run/tailplan:size=1m,mode=0700\n")}    cap_add:
      - CHOWN
      - DAC_READ_SEARCH
      - FOWNER
      - SETGID
      - SETUID

volumes:
  pressbed-data:

secrets:
  pressbed_upload_token:
    file: ./secrets/upload_token
  pressbed_session_secret:
    file: ./secrets/session_secret
`;

const TAILSCALE_COMPOSE = `# Pressbed pod: a Tailscale sidecar and the Pressbed server in one network namespace.
# Created by \`pressbed init\`. Works with Tailscale Serve. Pressbed is not made by or affiliated with Tailscale.
# Set TS_AUTHKEY in .env, then run \`docker compose up -d\`.
name: pressbed

services:
  ts-pressbed:
    image: tailscale/tailscale:stable
    hostname: \${TS_HOSTNAME:-pressbed}
    restart: unless-stopped
    environment:
      TS_AUTHKEY: \${TS_AUTHKEY:-}
      TS_HOSTNAME: \${TS_HOSTNAME:-pressbed}
      TS_STATE_DIR: /var/lib/tailscale
      TS_SERVE_CONFIG: /config/serve.json
      TS_USERSPACE: "false"
    volumes:
      - ts-pressbed-state:/var/lib/tailscale
      - ./serve.json:/config/serve.json:ro
    devices:
      - /dev/net/tun:/dev/net/tun
    cap_add:
      - NET_ADMIN
    security_opt:
      - no-new-privileges:true

  pressbed:
    image: @@IMAGE@@
    restart: unless-stopped
    init: true
    network_mode: "service:ts-pressbed"
    depends_on:
      - ts-pressbed
    environment:
      PRESSBED_HOST: 127.0.0.1
      PRESSBED_PORT: 9127
      PRESSBED_PROXY_HOST: 127.0.0.1
      PRESSBED_PROXY_PORT: 9128
      PRESSBED_DATA_DIR: /var/lib/tailplan
      PRESSBED_TOKEN_FILE: /run/secrets/pressbed_upload_token
      PRESSBED_SESSION_SECRET_FILE: /run/secrets/pressbed_session_secret
      PRESSBED_AUTH_MODES: tailscale,api_key
      PRESSBED_TRUST_TAILSCALE_IDENTITY: "1"
      PRESSBED_TAILSCALE_VIEWER: "1"
      PRESSBED_BASE_URL: \${PRESSBED_BASE_URL:-auto}
      PRESSBED_OWNER_LOGIN: \${PRESSBED_OWNER_LOGIN:-}
    volumes:
      - pressbed-data:/var/lib/tailplan
    secrets:
      - pressbed_upload_token
      - pressbed_session_secret
    read_only: true
    tmpfs:
      - /tmp:size=16m,mode=1777
      - /run/tailplan:size=1m,mode=0700
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - DAC_READ_SEARCH
      - FOWNER
      - SETGID
      - SETUID
    security_opt:
      - no-new-privileges:true

volumes:
  ts-pressbed-state:
  pressbed-data:

secrets:
  pressbed_upload_token:
    file: ./secrets/upload_token
  pressbed_session_secret:
    file: ./secrets/session_secret
`;

const SERVE_JSON = `{
  "TCP": {
    "443": {
      "HTTPS": true
    }
  },
  "Web": {
    "\${TS_CERT_DOMAIN}:443": {
      "Handlers": {
        "/": {
          "Proxy": "http://127.0.0.1:9128"
        }
      }
    }
  }
}
`;

const WRANGLER = `{
  // Pressbed on Cloudflare. Created by \`pressbed init --mode cloudflare\`.
  // Build the Worker first: see https://github.com/justcarlson/pressbed/blob/main/docs/cloudflare.md
  // Then set the secrets before the first request:
  //   wrangler secret put PRESSBED_TOKEN
  //   wrangler secret put PRESSBED_SESSION_SECRET   (optional)
  // Behind Cloudflare Access, also set PRESSBED_ACCESS_TEAM and PRESSBED_ACCESS_AUD.
  "name": "pressbed",
  "main": "dist/worker.js",
  "compatibility_date": "2026-07-01",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "PRESSBED", "class_name": "PressbedDO" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["PressbedDO"] }],
  // Optional: keep page objects in R2 and only metadata in the Durable Object.
  // "r2_buckets": [{ "binding": "BLOBS", "bucket_name": "pressbed-blobs" }],
  "observability": { "enabled": true },
}
`;

const caddyfile = (baseUrl: string): string => {
  const parsed = parseHttpUrl(baseUrl, "Base URL", true);
  const host = isStr(parsed) ? "pressbed.example.com" : parsed.host;
  return `# Caddy sends HTTPS traffic for ${host} to Pressbed. Another proxy needs the same one rule.\n${host} {\n  reverse_proxy 127.0.0.1:9127\n}\n`;
};

// --- Scaffold ------------------------------------------------------------------------------------

interface Options {
  readonly dir: string;
  readonly mode: InitMode;
  readonly hostname: string;
  readonly owner: string;
  readonly baseUrl: string;
  readonly image: string;
  readonly force: boolean;
}

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

const taken = (path: string): boolean => existsSync(path) || isLink(path);

const envValue = (path: string, name: string): string => {
  if (isLink(path) || !existsSync(path)) return "";
  const line = readFileSync(path, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}=`));
  return line === undefined ? "" : line.slice(name.length + 1).trim();
};

const secretNames = ["upload_token", "session_secret"] as const;

/** The files of each mode, as written. `secrets/` entries are named apart. */
const filesOf = (mode: InitMode): string[] =>
  mode === "local"
    ? ["compose.yaml", ".env", ".gitignore"]
    : mode === "proxy"
      ? ["compose.yaml", "Caddyfile", ".env", ".gitignore"]
      : mode === "cloudflare"
        ? ["wrangler.jsonc", ".env", ".gitignore"]
        : ["compose.yaml", "serve.json", ".env", ".gitignore"];

const usesSecrets = (mode: InitMode): boolean => mode !== "local";

const scaffold = (ctx: Ctx, options: Options): Effect.Effect<Record<string, unknown>, Failure> =>
  Effect.gen(function* () {
    const { mode, hostname, owner, image, force } = options;
    if (!TS_HOSTNAME_RE.test(hostname))
      return yield* fail(
        "The hostname must be a DNS label: lower-case letters, digits and hyphens.",
      );
    if (owner !== "" && !OWNER_LOGIN_RE.test(owner))
      return yield* fail("The owner login has characters that Tailscale logins do not use.");
    if (!IMAGE_RE.test(image)) return yield* fail("The image name is not valid.");
    let baseUrl = options.baseUrl;
    if (baseUrl !== "auto") {
      const parsed = parseHttpUrl(baseUrl, "Base URL", true);
      if (isStr(parsed)) return yield* fail(parsed);
      baseUrl = parsed.url;
    }
    if (mode === "proxy" && baseUrl === "auto")
      return yield* fail(
        "Proxy mode needs --base-url, the public HTTPS URL of your reverse proxy.",
      );
    if (mode === "local") baseUrl = LOCAL_URL;

    const directory = options.dir;
    const root = resolve(ctx.cwd, directory);
    const secretsDir = join(root, "secrets");
    const names = filesOf(mode);
    if (isLink(root) || isLink(secretsDir))
      return yield* fail(`${directory} or its secrets folder is a symlink. Use a real folder.`);
    const existing = names.filter((name) => taken(join(root, name)));
    if (existing.length > 0 && !force)
      return yield* fail(
        `${directory} already has ${existing.join(", ")}. Pass --force to replace these files.`,
      );

    const kept: string[] = [];
    const envPath = join(root, ".env");
    yield* attempt(
      () => {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        chmodSync(root, 0o700);
        if (usesSecrets(mode)) {
          mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
          chmodSync(secretsDir, 0o700);
          for (const name of secretNames) {
            const target = join(secretsDir, name);
            const keep =
              !isLink(target) && existsSync(target) && readFileSync(target, "utf8").trim() !== "";
            if (keep) {
              kept.push(name);
              chmodSync(target, 0o600);
            } else atomicWrite(target, `${tokenUrlsafe(32)}\n`, 0o600);
          }
        }
        const compose = (template: string) => template.replace("@@IMAGE@@", image);
        let env: string;
        if (mode === "local") {
          const token = envValue(envPath, "PRESSBED_TOKEN") || tokenUrlsafe(32);
          env = `PRESSBED_BASE_URL=${LOCAL_URL}\nPRESSBED_TOKEN=${token}\n`;
          atomicWrite(join(root, "compose.yaml"), compose(LOCAL_COMPOSE), 0o644);
        } else if (mode === "proxy") {
          env = `PRESSBED_BASE_URL=${baseUrl}\nPRESSBED_OWNER_LOGIN=${owner}\n`;
          atomicWrite(join(root, "compose.yaml"), compose(PROXY_COMPOSE), 0o644);
          atomicWrite(join(root, "Caddyfile"), caddyfile(baseUrl), 0o644);
        } else if (mode === "cloudflare") {
          env = `PRESSBED_BASE_URL=${baseUrl}\nPRESSBED_OWNER_LOGIN=${owner}\n`;
          atomicWrite(join(root, "wrangler.jsonc"), WRANGLER, 0o644);
        } else {
          const authkey = envValue(envPath, "TS_AUTHKEY");
          env =
            `TS_HOSTNAME=${hostname}\nPRESSBED_BASE_URL=${baseUrl}\n` +
            `PRESSBED_OWNER_LOGIN=${owner}\nTS_AUTHKEY=${authkey}\n`;
          atomicWrite(join(root, "compose.yaml"), compose(TAILSCALE_COMPOSE), 0o644);
          atomicWrite(join(root, "serve.json"), SERVE_JSON, 0o644);
        }
        atomicWrite(envPath, env, 0o600);
        atomicWrite(join(root, ".gitignore"), "secrets/\n.env\n", 0o644);
      },
      () => fail("Could not write the scaffold."),
    );

    const composePath = shellQuote(join(directory, "compose.yaml"));
    const envShown = shellQuote(join(directory, ".env"));
    const shown =
      baseUrl !== "auto"
        ? baseUrl
        : mode === "cloudflare"
          ? "https://pressbed.<your-subdomain>.workers.dev"
          : `https://${hostname}.<your-tailnet>.ts.net`;
    const nextSteps =
      mode === "local"
        ? [
            `docker compose -f ${composePath} up -d`,
            `grep '^PRESSBED_TOKEN=' ${envShown} | cut -d= -f2 | npx pressbed auth set --base-url ${LOCAL_URL} --allow-insecure-http`,
          ]
        : mode === "proxy"
          ? [
              `docker compose -f ${composePath} up -d`,
              `Send HTTPS traffic for ${shown} to http://127.0.0.1:9127. ${shellQuote(join(directory, "Caddyfile"))} shows one way.`,
              `npx pressbed connect ${shown}`,
            ]
          : mode === "cloudflare"
            ? [
                "git clone https://github.com/justcarlson/pressbed.git && cd pressbed && pnpm install --frozen-lockfile && pnpm --filter @pressbed/cloudflare build",
                `cd packages/cloudflare && pnpm dlx wrangler secret put PRESSBED_TOKEN < ${shellQuote(resolve(ctx.cwd, directory, "secrets", "upload_token"))}`,
                "pnpm dlx wrangler deploy",
                `npx pressbed connect ${shown}`,
              ]
            : [
                `Set TS_AUTHKEY in ${join(directory, ".env")} (create a key at https://login.tailscale.com/admin/settings/keys).`,
                `docker compose -f ${composePath} up -d`,
                `npx pressbed connect ${shown}`,
              ];
    return {
      mode,
      directory,
      files: [...names, ...(usesSecrets(mode) ? secretNames.map((name) => `secrets/${name}`) : [])],
      keptSecrets: kept,
      hostname,
      baseUrl,
      image,
      nextSteps,
    };
  });

const INIT_SPEC: ArgSpec = {
  opts: [
    { names: ["--mode"], kind: "one", choices: INIT_MODES },
    { names: ["--hostname"], kind: "one" },
    { names: ["--owner"], kind: "one" },
    { names: ["--base-url"], kind: "one" },
    { names: ["--image"], kind: "one" },
    { names: ["--force"], kind: "flag" },
    { names: ["--json"], kind: "flag" },
  ],
  positionals: [{ name: "dir", optional: true }],
};

const INIT_HELP =
  "usage: pressbed init [-h] [--mode {local,proxy,tailscale,cloudflare}] [--hostname HOSTNAME] [--owner OWNER] [--base-url BASE_URL] [--image IMAGE] [--force] [--json] [dir]\n";

export const initMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const prog = "pressbed init";
  const parsed = parseArgv(argv, INIT_SPEC);
  if (!isParsed(parsed)) return Effect.succeed(usageError(ctx, prog, parsed));
  if (flag(parsed, "help")) {
    ctx.out(INIT_HELP);
    return Effect.succeed(0);
  }
  const json = flag(parsed, "json");
  const mode = (one(parsed, "mode") ?? "tailscale") as InitMode;
  return scaffold(ctx, {
    dir: expandUser(ctx, parsed.pos[0] ?? DEFAULT_DIR),
    mode,
    hostname: one(parsed, "hostname") ?? "pressbed",
    owner: one(parsed, "owner") ?? "",
    baseUrl: one(parsed, "base-url") ?? "auto",
    image: one(parsed, "image") ?? DEFAULT_IMAGE,
    force: flag(parsed, "force"),
  }).pipe(
    Effect.map((result) => {
      if (json) {
        emitJson(ctx, { ok: true, ...result });
        return 0;
      }
      ctx.out(`Created ${String(result["directory"])}\n`);
      const kept = result["keptSecrets"];
      if (Array.isArray(kept) && kept.length > 0)
        ctx.out(`Kept existing secrets: ${kept.join(", ")}\n`);
      ctx.out("Next steps:\n");
      const steps = Array.isArray(result["nextSteps"]) ? result["nextSteps"] : [];
      steps.forEach((step, index) => ctx.out(`  ${index + 1}. ${String(step)}\n`));
      return 0;
    }),
    Effect.catch((problem) => Effect.succeed(report(ctx, prog, json, problem))),
  );
};
