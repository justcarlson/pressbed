/**
 * `pressbed init [dir] [--mode local|proxy|tailscale|cloudflare]` writes a hardened self-host
 * scaffold. The templates live in this file, so it works from an empty folder.
 */
import { Effect } from "effect";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { flag, one, opts } from "./args.ts";
import type { ArgSpec } from "./args.ts";
import {
  atomicWrite,
  attempt,
  emitJson,
  ensureDir,
  expandUser,
  isLink,
  isStr,
  parseHttpUrl,
  runCommand,
  shellQuote,
  taken,
  tokenUrlsafe,
} from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { fail } from "./connect.ts";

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
#
# Optional: active sites (\`pressbed site put DIR\`). A site opens on its own cookie-less listener,
# so site scripts never run on the origin that holds your session.
#   1. Uncomment the three PRESSBED_SITE_* lines below.
#   2. Add a second Serve handler to serve.json, next to the one on :443:
#        "TCP": { "8443": { "HTTPS": true } }
#        "Web": { "\${TS_CERT_DOMAIN}:8443": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:9129" } } } }
#   3. Set PRESSBED_SITE_BASE_URL in .env to https://<your-host>.<your-tailnet>.ts.net:8443
#      The same host on another port keeps the default PRESSBED_SITE_SANDBOX_MODE=opaque (CSP sandbox).
#      A different hostname may use PRESSBED_SITE_SANDBOX_MODE=separate-host.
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
      PRESSBED_BLOB_DIR: /var/lib/tailplan/blobs
      # PRESSBED_SITE_HOST: 127.0.0.1
      # PRESSBED_SITE_PORT: 9129
      # PRESSBED_SITE_BASE_URL: \${PRESSBED_SITE_BASE_URL}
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

/** The files a mode writes before `.env`, by name, in order. */
const templates = (mode: InitMode, image: string, baseUrl: string): Record<string, string> => {
  const compose = (template: string) => template.replace("@@IMAGE@@", image);
  return {
    local: { "compose.yaml": compose(LOCAL_COMPOSE) },
    proxy: { "compose.yaml": compose(PROXY_COMPOSE), Caddyfile: caddyfile(baseUrl) },
    cloudflare: { "wrangler.jsonc": WRANGLER },
    tailscale: { "compose.yaml": compose(TAILSCALE_COMPOSE), "serve.json": SERVE_JSON },
  }[mode];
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

interface Scaffold {
  readonly mode: InitMode;
  readonly directory: string;
  readonly files: ReadonlyArray<string>;
  readonly keptSecrets: ReadonlyArray<string>;
  readonly hostname: string;
  readonly baseUrl: string;
  readonly image: string;
  readonly nextSteps: ReadonlyArray<string>;
}

const envValue = (path: string, name: string): string => {
  if (isLink(path) || !existsSync(path)) return "";
  const line = readFileSync(path, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}=`));
  return line === undefined ? "" : line.slice(name.length + 1).trim();
};

const SECRET_NAMES = ["upload_token", "session_secret"] as const;

/** The `.env` text of a mode. It keeps a token or auth key that the old file had. */
const envText = (options: Options, baseUrl: string, envPath: string): string => {
  if (options.mode === "local") {
    const token = envValue(envPath, "PRESSBED_TOKEN") || tokenUrlsafe(32);
    return `PRESSBED_BASE_URL=${LOCAL_URL}\nPRESSBED_TOKEN=${token}\n`;
  }
  const common = `PRESSBED_BASE_URL=${baseUrl}\nPRESSBED_OWNER_LOGIN=${options.owner}\n`;
  if (options.mode !== "tailscale") return common;
  return `TS_HOSTNAME=${options.hostname}\n${common}TS_AUTHKEY=${envValue(envPath, "TS_AUTHKEY")}\n`;
};

/** Make each secret file, but keep one that already has a value. Returns the kept names. */
const writeSecrets = (secretsDir: string): string[] => {
  ensureDir(secretsDir);
  return SECRET_NAMES.filter((name) => {
    const target = join(secretsDir, name);
    const keep =
      !isLink(target) && existsSync(target) && readFileSync(target, "utf8").trim() !== "";
    if (keep) chmodSync(target, 0o600);
    else atomicWrite(target, `${tokenUrlsafe(32)}\n`, 0o600);
    return keep;
  });
};

const nextStepsOf = (ctx: Ctx, mode: InitMode, directory: string, shown: string): string[] => {
  const composeUp = `docker compose -f ${shellQuote(join(directory, "compose.yaml"))} up -d`;
  const connect = `npx pressbed connect ${shown}`;
  const tokenFile = shellQuote(resolve(ctx.cwd, directory, "secrets", "upload_token"));
  return {
    local: [
      composeUp,
      `grep '^PRESSBED_TOKEN=' ${shellQuote(join(directory, ".env"))} | cut -d= -f2 | npx pressbed auth set --base-url ${LOCAL_URL} --allow-insecure-http`,
    ],
    proxy: [
      composeUp,
      `Send HTTPS traffic for ${shown} to http://127.0.0.1:9127. ${shellQuote(join(directory, "Caddyfile"))} shows one way.`,
      connect,
    ],
    cloudflare: [
      "git clone https://github.com/justcarlson/pressbed.git && cd pressbed && pnpm install --frozen-lockfile && pnpm --filter @pressbed/cloudflare build",
      `cd packages/cloudflare && pnpm dlx wrangler secret put PRESSBED_TOKEN < ${tokenFile}`,
      "pnpm dlx wrangler deploy",
      connect,
    ],
    tailscale: [
      `Set TS_AUTHKEY in ${join(directory, ".env")} (create a key at https://login.tailscale.com/admin/settings/keys).`,
      composeUp,
      connect,
    ],
  }[mode];
};

const scaffold = (ctx: Ctx, options: Options): Effect.Effect<Scaffold, Failure> =>
  Effect.gen(function* () {
    const { mode, hostname, owner, image, force } = options;
    if (!TS_HOSTNAME_RE.test(hostname))
      return yield* fail(
        "The hostname must be a DNS label: lower-case letters, digits and hyphens.",
      );
    if (owner !== "" && !OWNER_LOGIN_RE.test(owner))
      return yield* fail("The owner login has characters that Tailscale logins do not use.");
    if (!IMAGE_RE.test(image)) return yield* fail("The image name is not valid.");
    const parsed =
      options.baseUrl === "auto" ? "auto" : parseHttpUrl(options.baseUrl, "Base URL", true);
    if (isStr(parsed) && parsed !== "auto") return yield* fail(parsed);
    const checked = isStr(parsed) ? parsed : parsed.url;
    if (mode === "proxy" && checked === "auto")
      return yield* fail(
        "Proxy mode needs --base-url, the public HTTPS URL of your reverse proxy.",
      );
    const baseUrl = mode === "local" ? LOCAL_URL : checked;

    const directory = options.dir;
    const root = resolve(ctx.cwd, directory);
    const secretsDir = join(root, "secrets");
    const files = templates(mode, image, baseUrl);
    const names = [...Object.keys(files), ".env", ".gitignore"];
    if (isLink(root) || isLink(secretsDir))
      return yield* fail(`${directory} or its secrets folder is a symlink. Use a real folder.`);
    const existing = names.filter((name) => taken(join(root, name)));
    if (existing.length > 0 && !force)
      return yield* fail(
        `${directory} already has ${existing.join(", ")}. Pass --force to replace these files.`,
      );

    const envPath = join(root, ".env");
    const kept = yield* attempt(
      () => {
        ensureDir(root);
        const keptSecrets = mode === "local" ? [] : writeSecrets(secretsDir);
        for (const [name, text] of Object.entries(files))
          atomicWrite(join(root, name), text, 0o644);
        atomicWrite(envPath, envText(options, baseUrl, envPath), 0o600);
        atomicWrite(join(root, ".gitignore"), "secrets/\n.env\n", 0o644);
        return keptSecrets;
      },
      () => fail("Could not write the scaffold."),
    );

    const shown =
      baseUrl !== "auto"
        ? baseUrl
        : mode === "cloudflare"
          ? "https://pressbed.<your-subdomain>.workers.dev"
          : `https://${hostname}.<your-tailnet>.ts.net`;
    const secretFiles = mode === "local" ? [] : SECRET_NAMES.map((name) => `secrets/${name}`);
    return {
      mode,
      directory,
      files: [...names, ...secretFiles],
      keptSecrets: kept,
      hostname,
      baseUrl,
      image,
      nextSteps: nextStepsOf(ctx, mode, directory, shown),
    };
  });

export const INIT_SPEC: ArgSpec = {
  opts: [
    { names: ["--mode"], kind: "one", choices: INIT_MODES },
    ...opts("one", "hostname", "owner", "base-url", "image"),
    ...opts("flag", "force", "json"),
  ],
  positionals: [{ name: "dir", optional: true }],
};

const INIT_HELP =
  "usage: pressbed init [-h] [--mode {local,proxy,tailscale,cloudflare}] [--hostname HOSTNAME] [--owner OWNER] [--base-url BASE_URL] [--image IMAGE] [--force] [--json] [dir]\n";

export const initMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> =>
  runCommand(ctx, "pressbed init", argv, INIT_SPEC, INIT_HELP, (parsed, json) =>
    scaffold(ctx, {
      dir: expandUser(ctx, parsed.pos[0] ?? DEFAULT_DIR),
      mode: INIT_MODES.find((mode) => mode === one(parsed, "mode")) ?? "tailscale",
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
        ctx.out(`Created ${result.directory}\n`);
        if (result.keptSecrets.length > 0)
          ctx.out(`Kept existing secrets: ${result.keptSecrets.join(", ")}\n`);
        ctx.out("Next steps:\n");
        result.nextSteps.forEach((step, index) => ctx.out(`  ${index + 1}. ${step}\n`));
        return 0;
      }),
    ),
  );
