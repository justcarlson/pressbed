# Docker deployment

## Run the container

Start the [Compose service](../compose.yaml) on loopback and check readiness.

```sh
docker compose up -d
curl -fsS http://127.0.0.1:9127/readyz
```

Use the pinned image in the Compose file or enable its local build.
The named volume holds the database, page objects and generated upload token.
For a managed deployment, see [Cloudflare](cloudflare.md).

## Upload token

With no supplied token, the first start creates `/var/lib/tailplan/token`.
Read it only in a private terminal with `docker compose exec pressbed cat /var/lib/tailplan/token`.
To rotate a generated token, stop the container, remove that file and restart.
For a supplied token, set either `PRESSBED_TOKEN_FILE` or `PRESSBED_TOKEN`.
A mounted `/run/secrets/tailplan_upload_token` is the default secret file.

The bootstrap token grants admin access. Give each client a named key through `/connect` or `/cli/auth`.

## Non-root and root-owned secret mounts

The Compose service runs as UID 10001 with all capabilities dropped.
Give that user read access to each secret and deny group and other access.
For root-owned Docker secrets, start the entrypoint as root so it can stage files before dropping privileges.
Use the following settings in place of the default user and capability settings.

```yaml
services:
  pressbed:
    user: "0:0"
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

Keep the backend on loopback. Set `PRESSBED_BASE_URL` to the external HTTPS origin.
For example, use this Caddy configuration.

```text
pressbed.example.com {
  reverse_proxy 127.0.0.1:9127
}
```

For Nginx, preserve the Host and forwarded protocol, and allow upload bodies through the proxy.
For Cloudflare Tunnel, point the tunnel at `http://127.0.0.1:9127`.
Never expose the default `network` viewer mode to the internet. Anyone who can reach a link draft can read it.
Protect the origin with Access or require sessions with [OIDC](auth-oidc.md).

## Tailscale Serve sidecar

```sh
npx -y pressbed init pressbed-pod --owner you@github
cd pressbed-pod
```

Set `TS_AUTHKEY` in the generated `.env` before running `docker compose up -d`.
Keep the key private. Use a tagged device with the minimum required access.
The sidecar and Pressbed share a network namespace. Publish no host port.
Trust identity headers only if Tailscale Serve is the sole path to the proxy listener.
Passive viewing permits page reads. Sign in to manage drafts.

## Ingest worker

A separate worker processes new files and sites. Use a dedicated key.

```sh
pressbed keys create worker --scope worker
```

For Compose, save the key as `PRESSBED_WORKER_KEY` in a private `.env` and run `docker compose --profile worker up -d`.
For systemd, install the [worker unit](../examples/pressbed-worker.service) and supply the key as a credential.
For a manual run, set `PRESSBED_BASE_URL` and run `pressbed worker --token-file KEY_FILE --once`.

Install ffmpeg and ffprobe for media and Chromium for site screenshots.
Missing tools can leave steps skipped. Use `pressbed reindex REF` after installing them.

### Summaries and transcripts

Only send content to endpoints approved for that data.
Set `PRESSBED_WORKER_LLM_BASE_URL` and `PRESSBED_WORKER_LLM_MODEL` for summaries.
Use `PRESSBED_WORKER_TRANSCRIBE_URL` for remote transcription or `PRESSBED_WORKER_TRANSCRIBE_CMD` for a local program.
The program takes an audio path at `{input}`, writes text to stdout and exits with 4 for silence.

## Agent-delivery node

On a machine running [T3](https://t3.codes), create a dedicated node key.
Its account determines which artifacts the agent can reach.

1. Run `pressbed keys create node-1 --scope node`. Store the key in `~/.config/pressbed-node/node.key` with mode `0600`.
2. Run `pressbed node pair --base-url https://pressbed.example.com` and check `pressbed node status`.
3. Install the [user unit](../deploy/pressbed-node.service). Keep T3 on loopback and use the HTTP adapter to launch threads.

## Environment reference

Use the [settings catalog](../packages/core/env-contract.json) for names, legacy aliases and server flags.
Set only one name for each option. Conflicting values can prevent startup.
See [roles and sign-in](auth-oidc.md), [public sharing](public-sharing.md) and [Worker settings](cloudflare.md#settings).

## Backups and restore

Stop writes before copying the volume. Verify the volume name with `docker volume ls` if you changed the Compose project name.
Protect the archive like an admin key. Back up external blobs, mounted secrets and any separate share ledger too.

```sh
docker compose stop pressbed
docker run --rm -v pressbed_pressbed-data:/data:ro -v "$PWD":/backup busybox \
  tar czf /backup/pressbed-data.tgz -C /data .
docker compose start pressbed
```

Restore into an empty volume on the target. Keep the original until you verify the restore.

```sh
docker run --rm -v pressbed_pressbed-data:/data -v "$PWD":/backup:ro busybox \
  sh -c "tar xzf /backup/pressbed-data.tgz -C /data && chown -R 10001:10001 /data"
docker compose up -d
curl -fsS http://127.0.0.1:9127/readyz
```

For a logical migration, follow [Move the data](cloudflare.md#move-the-data).
When changing identity providers, [link existing accounts](auth-oidc.md#move-to-a-new-issuer).
