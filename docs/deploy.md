# Docker deployment

This guide covers the Docker image `ghcr.io/justcarlson/pressbed:0.12.0`.
Use it for a local server, a server behind a reverse proxy, or a private server on Tailscale Serve.
For Cloudflare Workers, read [Cloudflare deployment](cloudflare.md).

## Run the container

The root `compose.yaml` is the quickstart. It starts one hardened container on `127.0.0.1:9127`.

```sh
docker compose up -d
curl -fsS http://127.0.0.1:9127/readyz
```

The container runs as user `10001:10001` with a read-only root filesystem, no capabilities and `no-new-privileges`.
It needs no prerequisites: no secret file, no host folder and no environment variable.
Data lives in the named volume `pressbed-data`, mounted at `/var/lib/tailplan`.
That path keeps its old name so that earlier installs keep working.

To build the image from a checkout, comment out `image` in `compose.yaml` and enable `build: .`.

## Upload token

Pressbed picks the upload token from the first source that is set:

1. Explicit `PRESSBED_TOKEN_FILE`. A missing file stops the server at start.
2. `PRESSBED_TOKEN`, as plain text. Never set both this and a token file.
3. `/run/secrets/tailplan_upload_token`, when that file exists and `PRESSBED_TOKEN` is blank.
4. `/var/lib/tailplan/token`. Pressbed creates this file on first start.

The generated token is 32 random bytes in base64url. The file has mode `0600`.
Pressbed prints only the path of the file in its log, never the token.
Read the token with `docker compose exec pressbed cat /var/lib/tailplan/token`.
With `docker run --name pressbed`, use `docker exec pressbed` instead.
To rotate it, stop the container, delete the file and start the container again.

The token has the `admin` role. Do not copy it to workstations that do not need admin rights.
Create a named key for each client at `/cli/auth` or with the `/connect` page.

## Non-root and root-owned secret mounts

There are two ways to run the image.

With `--user 10001:10001` and `--cap-drop=ALL`, the entrypoint does nothing special.
A secret file must be readable by user `10001`. Use mode `0400` and that owner, or use `PRESSBED_TOKEN`.
This is the default in `compose.yaml`.

As root, the entrypoint copies each secret file to `/run/tailplan` for the runtime user.
Then it drops to user `10001`.
This suits Docker secrets, which are owned by root.
Root needs these capabilities: `CHOWN`, `DAC_READ_SEARCH`, `FOWNER`, `SETGID` and `SETUID`.
Add a `tmpfs` at `/run/tailplan` with mode `0700` as well.

```yaml
services:
  pressbed:
    image: ghcr.io/justcarlson/pressbed:0.12.0
    read_only: true
    tmpfs:
      - /tmp:size=16m,mode=1777
      - /run/tailplan:size=1m,mode=0700
    cap_drop: [ALL]
    cap_add: [CHOWN, DAC_READ_SEARCH, FOWNER, SETGID, SETUID]
    security_opt: ["no-new-privileges:true"]
    secrets: [tailplan_upload_token]
secrets:
  tailplan_upload_token:
    file: ./secrets/upload_token
```

## Reverse proxy

Bind Pressbed to the loopback address and let the proxy hold the certificate.
Set `PRESSBED_BASE_URL` to the public HTTPS URL, with no trailing slash.

Caddy:

```text
pressbed.example.com {
  reverse_proxy 127.0.0.1:9127
}
```

Nginx:

```text
server {
  listen 443 ssl;
  server_name pressbed.example.com;
  client_max_body_size 8m;
  location / {
    proxy_pass http://127.0.0.1:9127;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Cloudflare Tunnel:

```sh
cloudflared tunnel --url http://127.0.0.1:9127
```

For a named tunnel, point a public hostname at `http://127.0.0.1:9127`.
Put Cloudflare Access in front of it, or set up [OIDC sign-in](auth-oidc.md), so that only the right people reach the server.
Do not publish the server to the internet with the default `network` viewer mode.
In that mode, anyone who can reach a `link` draft URL can read it.

## Tailscale Serve sidecar

`pressbed init` writes a pod that you can start with `docker compose up -d`:

```sh
npx -y pressbed init pressbed-pod --owner you@github
```

The pod has two containers in one network namespace.
The `tailscale/tailscale` sidecar joins your tailnet and runs Tailscale Serve from `serve.json`.
The Pressbed container binds `127.0.0.1:9127` and a proxy listener at `127.0.0.1:9128`.
Tailscale Serve proxies HTTPS to port `9128`.
The pod publishes no host port.

Set `TS_AUTHKEY` in `.env` before the first start.
Create the key in the Tailscale admin console. Use a reusable key with a tag when you can.

The pod sets these variables:

- `PRESSBED_PROXY_HOST` and `PRESSBED_PROXY_PORT` open the proxy listener.
- `PRESSBED_TRUST_TAILSCALE_IDENTITY=1` trusts the identity header on that listener only.
- `PRESSBED_TAILSCALE_VIEWER=1` lets tailnet users read pages without a sign-in step.
- `PRESSBED_OWNER_LOGIN` maps your Tailscale login to the owner account.
- `PRESSBED_AUTH_MODES=tailscale,api_key` allows Tailscale and key sign-in.

Turn on identity trust only when Tailscale Serve is the sole path to the proxy listener.
The passive viewer reads draft pages only. The dashboard, the API and every change still need a sign-in or a key.

## Ingest worker

Pressbed runs a pipeline on each new file or site.
The server queues one job per step. A separate worker claims the jobs and does the work.
The server never runs ffmpeg or a browser itself.

The steps depend on the kind of draft:

- A video runs `probe`, `thumb`, `transcript`, `summary` and `index`.
- An audio file runs `probe`, `transcript`, `summary` and `index`.
- An image or a ZIP file runs `probe`, `thumb` and `index`.
- A site runs `site_shot`, `summary` and `index`.
- A text file runs `probe`, `summary` and `index`.
- Any other file runs `probe` and `index`.

The steps of one draft run in order. A step that needs a missing tool is skipped, and the pipeline goes on.
A failed step is tried up to three times. A worker that stops leaves its lease to run out after 300 seconds.
The dashboard shows the pipeline as `Pipeline N/N`.

The worker is a command, `pressbed worker`. It has no dependency except Node.
It uses `ffmpeg` and `ffprobe` for media, and a headless Chromium for site screenshots.
Make a key with the `worker` scope, and run the worker on any host that can reach the server:

```sh
pressbed keys create worker --scope worker
PRESSBED_BASE_URL=https://pressbed.example.com PRESSBED_API_KEY=... pressbed worker
```

Use `--once` to stop when no job is open. Use `--token-file PATH` to read the key from a file.
`pressbed reindex REF` queues the pipeline again for one draft.

A worker keeps a lease alive with a heartbeat while a step runs. If the server says the lease is gone, the worker stops the step and sends nothing.
Each step runs in a private temp folder that the worker removes at the end.

A page of a site is user content, so the screenshot step boxes it in.
Chromium resolves only the host of the site, and the worker blocks every request to another origin.

### Systemd

`examples/pressbed-worker.service` is a hardened unit.
It sets `NoNewPrivileges=yes`, `PrivateTmp=yes` and `ProtectSystem=strict`, and it passes the key as a credential file.

### Compose

The `worker` profile of `compose.yaml` builds the worker image from the checkout.

```sh
docker compose --profile worker up -d
```

Set `PRESSBED_WORKER_KEY` in `.env` first.
The container has a read-only root, no capabilities and a small `/tmp`.

### Summaries and transcripts

The worker calls no model unless you set one.
Set `PRESSBED_WORKER_LLM_BASE_URL` and `PRESSBED_WORKER_LLM_MODEL` to write summaries with an OpenAI-compatible endpoint.
Set `PRESSBED_WORKER_TRANSCRIBE_URL` to send audio to an OpenAI-compatible transcription endpoint.
Or set `PRESSBED_WORKER_TRANSCRIBE_CMD` to run a local program. Write `{input}` where the audio path goes, and the program prints the text.
Exit code 4 from that program means that the audio holds no speech.
The worker never sends your Pressbed key to these endpoints.

## Agent-delivery node

`pressbed node` runs on a machine that has [T3](https://t3.codes). It follows the event stream with a `node` key. An editor can ask for the agent on a comment, or the owner can start a chat. The node then starts an idle T3 thread in `approval-required` mode. It mints a 15-minute turn token for that one thread and artifact, and sends the prompt. The agent never sees the node key.

1. Create a key: `pressbed keys create node-1 --scope node`. Save it as `~/.config/pressbed-node/node.key` (mode 0600).
2. Pair with T3: `pressbed node pair --base-url https://pressbed.example`. `pressbed node status` shows what the node will use.
3. Install [`deploy/pressbed-node.service`](../deploy/pressbed-node.service) as a user unit. It keeps the key in a systemd credential and writes only under `~/.pressbed`.

Only the node account's role on an artifact decides a comment turn. The default minimum is rank 4 (editor). Set `PRESSBED_NODE_TRIGGER_MIN_ROLE` to change it; no value below 3 is accepted. `PRESSBED_NODE_T3_URL` overrides the T3 URL, which must be loopback. `PRESSBED_NODE_T3_PROJECT_ID` names the T3 project that launched threads join; without it each thread starts in a scratch workspace. The `cli` adapter can only send to an existing thread, so a node that launches threads uses the default `http` adapter. The node reports `delivered` or `failed` through the typed comment and chat endpoints. It never writes raw documents.

## Environment reference

`packages/core/env-contract.json` lists every supported `PRESSBED_*` variable, its CLI flag when one exists, and its legacy `TAILPLAN_*` alias.
Secrets, email lists, `PRESSBED_READ_ONLY`, `PRESSBED_AUDIT_HMAC_KEY`, `PRESSBED_PREVIEW_RENDERER` and all `PRESSBED_PUBLIC_*` variables are environment-only.
If both names hold different values, the server stops at start with a clear error.

| Variable                                                                                                   | Purpose                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRESSBED_HOST`, `PRESSBED_PORT`                                                                           | Main listener. Default `0.0.0.0` and `9127`.                                                                                                                     |
| `PRESSBED_DATA_DIR`                                                                                        | Data folder. Default `/var/lib/tailplan` in the image.                                                                                                           |
| `PRESSBED_BASE_URL`                                                                                        | Public base URL, or `auto`.                                                                                                                                      |
| `PRESSBED_TOKEN`, `PRESSBED_TOKEN_FILE`                                                                    | Upload token, as text or as a file.                                                                                                                              |
| `PRESSBED_SESSION_SECRET`, `PRESSBED_SESSION_SECRET_FILE`                                                  | Cookie signing secret. Required for OIDC; derived from the token otherwise.                                                                                      |
| `PRESSBED_ADMIN_EMAILS`, `PRESSBED_VIEWER_EMAILS`                                                          | Small-team roles by email. See [sign-in and roles](auth-oidc.md).                                                                                                |
| `PRESSBED_RBAC_POLICY_FILE`                                                                                | Full role policy file. Not with the email lists.                                                                                                                 |
| `PRESSBED_OIDC_*`                                                                                          | OpenID Connect sign-in. See [sign-in and roles](auth-oidc.md).                                                                                                   |
| `PRESSBED_AUTH_MODES`                                                                                      | Sign-in modes: `oidc`, `api_key`, `tailscale`.                                                                                                                   |
| `PRESSBED_VIEWER_AUTH_MODE`                                                                                | `network`, `per-draft` or `session`.                                                                                                                             |
| `PRESSBED_MAX_VISIBILITY`                                                                                  | Widest visibility that an upload may ask for.                                                                                                                    |
| `PRESSBED_READ_ONLY`                                                                                       | Start with the write fence on. An admin can lift it.                                                                                                             |
| `PRESSBED_ALLOW_ANONYMOUS_UPLOADS`                                                                         | Allow uploads with no key.                                                                                                                                       |
| `PRESSBED_UPLOAD_IP_LIMIT`, `PRESSBED_UPLOAD_KEY_LIMIT`                                                    | Uploads per minute per address and per key.                                                                                                                      |
| `PRESSBED_PROXY_HOST`, `PRESSBED_PROXY_PORT`                                                               | Proxy listener behind Tailscale Serve.                                                                                                                           |
| `PRESSBED_TRUST_TAILSCALE_IDENTITY`, `PRESSBED_TAILSCALE_VIEWER`                                           | Tailscale identity trust and passive viewing.                                                                                                                    |
| `PRESSBED_OWNER_LOGIN`, `PRESSBED_ALLOWED_LOGINS`                                                          | Owner login, and logins that may sign in.                                                                                                                        |
| `PRESSBED_AUDIT_HMAC_KEY`                                                                                  | Key that signs actor hashes in the audit log.                                                                                                                    |
| `PRESSBED_PUBLIC_*`                                                                                        | Internet links. See [public sharing](public-sharing.md).                                                                                                         |
| `PRESSBED_SITE_TITLE`                                                                                      | Name that pages show in the header and the tab title. Default `Pressbed`.                                                                                        |
| `PRESSBED_ACCENT_PALETTE`                                                                                  | Accent colour of the pages: one of the 11 Pigment palette ids. Default: the built-in blue. Each user picks light, dark or system, and grid or list, in the page. |
| `PRESSBED_WORKER_CONCURRENCY`, `PRESSBED_WORKER_POLL_MS`, `PRESSBED_WORKER_HEARTBEAT_MS`                   | Worker jobs at once (1 to 8, default 2), wait between empty claims (default 5000) and time between heartbeats (default 60000). CLI only.                         |
| `PRESSBED_WORKER_ID`                                                                                       | Name that the worker sends when it claims a job. CLI only.                                                                                                       |
| `PRESSBED_WORKER_FFMPEG`, `PRESSBED_WORKER_FFPROBE`, `PRESSBED_WORKER_CHROMIUM`                            | Tool programs. Defaults: `ffmpeg`, `ffprobe`, and the first Chromium found. CLI only.                                                                            |
| `PRESSBED_WORKER_LLM_BASE_URL`, `PRESSBED_WORKER_LLM_MODEL`, `PRESSBED_WORKER_LLM_API_KEY`                 | Summary endpoint of the worker. Without a URL and a model, summaries are skipped. CLI only.                                                                      |
| `PRESSBED_WORKER_TRANSCRIBE_URL`, `PRESSBED_WORKER_TRANSCRIBE_MODEL`, `PRESSBED_WORKER_TRANSCRIBE_API_KEY` | Transcription endpoint of the worker. The model defaults to `whisper-1`. CLI only.                                                                               |
| `PRESSBED_WORKER_TRANSCRIBE_CMD`                                                                           | Local transcriber. Use `{input}` for the audio path. CLI only.                                                                                                   |

## Backups and restore

All state is in the data folder: the SQLite database, page objects and the bootstrap token.
Stop writes first, then copy the volume.
Fence the server with `POST /api/admin/read-only` and `{"readOnly": true}`, or stop the container.

Back up the volume:

```sh
docker compose stop pressbed
docker run --rm -v pressbed_pressbed-data:/data:ro -v "$PWD":/backup busybox \
  tar czf /backup/pressbed-data.tgz -C /data .
docker compose start pressbed
```

Restore into an empty volume:

```sh
docker compose down
docker volume rm pressbed_pressbed-data
docker run --rm -v pressbed_pressbed-data:/data -v "$PWD":/backup busybox \
  sh -c "tar xzf /backup/pressbed-data.tgz -C /data && chown -R 10001:10001 /data"
docker compose up -d
```

The volume name starts with the Compose project name, `pressbed`. Check it with `docker volume ls`.

For a move between hosts, or between Docker and Cloudflare, use the snapshot export.
`GET /api/admin/snapshot/export` returns every table and page object as one JSON document.
`POST /api/admin/snapshot/import` loads it into an empty server and returns a parity receipt.
Read [Cloudflare deployment](cloudflare.md#move-the-data) for the steps.

## Link a sign-in to an account

When you change the OIDC issuer, link the new sign-in to the old account:

```sh
docker compose exec pressbed pressbed-server link-principal \
  --to-iss https://new.example.com --to-sub NEW_SUBJECT \
  --from-iss https://old.example.com --email user@example.com
```

Add `--dry-run` to check first. The old principal stays valid.
