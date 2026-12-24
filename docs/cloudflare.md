# Cloudflare deployment

Use a Worker and a SQLite Durable Object for a managed deployment.
Use [Docker](deploy.md) if you need Tailscale identity or [public snapshots](public-sharing.md).

## Deploy

From a checkout with Node 24 or later, pnpm and a Cloudflare account, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm --filter @pressbed/cloudflare build
cd packages/cloudflare
pnpm dlx wrangler secret put PRESSBED_TOKEN
pnpm dlx wrangler deploy
```

For local tests, run `pnpm dlx wrangler dev` from that folder.
SQLite stores page objects by default. To use R2, create a bucket and enable the `BLOBS` binding in [wrangler.jsonc](../packages/cloudflare/wrangler.jsonc).

## Settings

Set `PRESSBED_BASE_URL` to the public HTTPS origin.
Use Worker secrets for the admin token and a separate session secret.
The Worker has no file system for secret mounts.
For active sites, route a separate HTTPS origin to the same Worker and set `PRESSBED_SITE_BASE_URL` to that origin.
See the [Worker settings and validation](../packages/cloudflare/src/env.ts) if startup returns 503.

## Sign-in

1. Create a self-hosted Access application for the Worker hostname.
2. Set `PRESSBED_ACCESS_TEAM` to the team domain and `PRESSBED_ACCESS_AUD` to the application AUD tag.
3. Set `PRESSBED_OWNER_LOGIN` to the owner's Access email. Limit sign-in with `PRESSBED_ALLOWED_LOGINS`.
4. Verify sign-in before directing users to the Worker. Keep the admin key private.

## The write fence

Start fenced with `PRESSBED_READ_ONLY=1` or change the running instance through the admin API.
Check the result with `GET /api/admin/read-only`.

```sh
curl -fsS -X POST "$BASE/api/admin/read-only" \
  -H "Authorization: Bearer $PRESSBED_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"readOnly": true}'
```

## Move the data

For a move between Node and Cloudflare, budget for base64 expansion.
The snapshot import body must fit the target limit (100 MiB on the Worker, 512 MiB on Node).

1. Fence the source and verify that writes stop.
2. Save `GET /api/admin/snapshot/export` as sensitive data.
3. Send the JSON to `POST /api/admin/snapshot/import` on an empty, unfenced target.
4. Check `ok`, row counts and object digests in the receipt. Stop on any mismatch.
5. Direct traffic to the target. Keep the old instance fenced.
