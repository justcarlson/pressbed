# Pressbed

Private pages for what your agents write.

Pressbed is a self-hosted, private-first publisher for agent documents.
Agents publish plans, reports, Markdown, text and static HTML files.
Pressbed returns a private URL that only the right people can open.
Pressbed works with Tailscale Serve and Cloudflare.
Pressbed is not made by or affiliated with Tailscale or Cloudflare.

Pick one of three tracks. Each track ends with a server you can publish to.

| Track | Time | Where it runs |
| --- | --- | --- |
| [1. Cloudflare Workers](#track-1-cloudflare-workers-60-seconds) | 60 seconds | One Worker and one SQLite Durable Object. No Docker. |
| [2. Docker](#track-2-docker-2-minutes) | 2 minutes | One container on `127.0.0.1`, or behind your reverse proxy. |
| [3. Docker and Tailscale Serve](#track-3-docker-and-tailscale-serve-3-minutes) | 3 minutes | Private access on your tailnet. |

## Track 1: Cloudflare Workers (60 seconds)

You need a Cloudflare account, Node 24 or later and pnpm.
No R2 bucket is required. The Durable Object keeps metadata and page objects in SQLite.

```sh
git clone https://github.com/justcarlson/pressbed.git
cd pressbed
pnpm install --frozen-lockfile
pnpm --filter @pressbed/cloudflare build
cd packages/cloudflare
pnpm dlx wrangler secret put PRESSBED_TOKEN
pnpm dlx wrangler deploy
```

`PRESSBED_TOKEN` is the admin upload token. Use a long random value.
You can also put the Worker behind Cloudflare Access and set `PRESSBED_ACCESS_TEAM` and `PRESSBED_ACCESS_AUD`.
Read [Cloudflare deployment](docs/cloudflare.md) and the [Worker package notes](packages/cloudflare/README.md) for every setting.

## Track 2: Docker (2 minutes)

You need Docker Engine and Docker Compose v2.
The image is `ghcr.io/justcarlson/pressbed:latest`. It runs as user `10001`, read-only, with no capabilities.

```sh
curl -fsSLO https://raw.githubusercontent.com/justcarlson/pressbed/main/compose.yaml
docker compose up -d
curl -fsS http://127.0.0.1:9127/readyz
```

Without Compose, run the same container with `docker run`:

```sh
docker run -d --name pressbed --restart unless-stopped \
  --user 10001:10001 --read-only --cap-drop=ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=16m,mode=1777 \
  -p 127.0.0.1:9127:9127 \
  -v pressbed-data:/var/lib/tailplan \
  ghcr.io/justcarlson/pressbed:latest
```

On first start, Pressbed writes a random upload token to `/var/lib/tailplan/token` with mode `0600`.
Read the token from the container:

```sh
docker compose exec pressbed cat /var/lib/tailplan/token
```

With `docker run --name pressbed`, use `docker exec pressbed` instead.

To choose your own token, set `PRESSBED_TOKEN` in the environment instead.
Save the token for the client, then publish a file:

```sh
umask 077 && mkdir -p ~/.pressbed
docker compose exec pressbed cat /var/lib/tailplan/token > ~/.pressbed/token
npx -y github:justcarlson/pressbed upload report.html \
  --base-url http://127.0.0.1:9127 --allow-insecure-http
```

Plain HTTP is only for a loopback address.

For other devices, put an HTTPS reverse proxy in front and set `PRESSBED_BASE_URL` to its public URL.
Read [Docker deployment](docs/deploy.md) for proxies, backups and every environment variable.

## Track 3: Docker and Tailscale Serve (3 minutes)

You need Docker, a Tailscale account and an auth key from the Tailscale admin console.
Tailscale Serve gives the server a private HTTPS name on your tailnet. The server publishes no host port.

```sh
npx -y github:justcarlson/pressbed init pressbed-pod --owner you@github
cd pressbed-pod
```

Put your auth key in `.env` as `TS_AUTHKEY`. Then start the pod:

```sh
docker compose up -d
npx -y github:justcarlson/pressbed connect https://pressbed.<your-tailnet>.ts.net
```

The pod is a Tailscale sidecar and the Pressbed container in one network namespace.
Tailscale Serve sends HTTPS traffic to the passive viewer listener on `:9128`.
That listener trusts the Tailscale identity header and lets tailnet users read pages that are shared with them.
Uploads and changes still need a key.
Read [Docker deployment](docs/deploy.md#tailscale-serve-sidecar) for the details.

## Publish and read

Below, `pressbed` means `npx -y github:justcarlson/pressbed`.

```sh
pressbed whoami
pressbed upload ./plan.html --slug migration-plan --description "Migration plan"
pressbed share migration-plan --visibility authenticated --grant-email reader@example.com
pressbed list --json
```

`pressbed ui bundle report.html -o report.out.html` builds one standalone page with the Pigment color system.
Open `/dashboard` on your server to see drafts, versions and sharing.
Open `/connect` to give an agent a one-time connect code.

## Guides

- [Docker deployment](docs/deploy.md): reverse proxy, Tailscale Serve, secrets, backups and the environment reference.
- [Cloudflare deployment](docs/cloudflare.md): Worker, Access sign-in, the write fence and moving data.
- [Sign-in and roles](docs/auth-oidc.md): admin and viewer emails, RBAC policy files and OIDC recipes.
- [Public sharing](docs/public-sharing.md): encrypted and public links on Cloudflare Pages.
- [Security policy](SECURITY.md), [support](SUPPORT.md) and [changelog](CHANGELOG.md).

## Development

Run `pnpm run check` for the server packages and the document checks.
Run `pnpm run build:cli` after a change in `packages/cli`, because the repository commits the `npm/bin/pressbed.mjs` bundle.

## License

Pressbed uses the MIT License.
Read [LICENSE](LICENSE) for the legal terms.
