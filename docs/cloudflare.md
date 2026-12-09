# Cloudflare deployment

Pressbed runs on one Cloudflare Worker and one SQLite Durable Object.
The Durable Object keeps metadata and page objects in SQLite. Page objects use 1 MiB chunks.
No R2 bucket is required. An optional R2 binding named `BLOBS` moves page objects to R2.

## Deploy

You need a Cloudflare account, Node 24 or later and pnpm.

```sh
git clone https://github.com/justcarlson/pressbed.git
cd pressbed
pnpm install --frozen-lockfile
pnpm --filter @pressbed/cloudflare build
cd packages/cloudflare
pnpm dlx wrangler secret put PRESSBED_TOKEN
pnpm dlx wrangler deploy
```

The build writes `dist/worker.js`. It bakes the web assets, themes and UI chunks into the bundle.
`PressbedDO` is the only Durable Object class. `wrangler.jsonc` holds the binding and the SQLite migration.
Run `pnpm dlx wrangler dev` in `packages/cloudflare` for a local test.

To use R2, create a bucket and enable the `r2_buckets` entry in `wrangler.jsonc`.
Set the binding name to `BLOBS`.

## Settings

Set each value as a Worker secret or a var. Each `PRESSBED_*` name also reads as `TAILPLAN_*`.

| Name | Use |
| --- | --- |
| `PRESSBED_TOKEN` | Required. The admin API key. Use a Worker secret. |
| `PRESSBED_SESSION_SECRET` | Optional. A cookie secret. It must differ from the token. |
| `PRESSBED_BASE_URL` | Public origin, such as `https://pressbed.example.com`. |
| `PRESSBED_READ_ONLY` | `1` starts fenced: reads work and writes answer 503. |
| `PRESSBED_ACCESS_TEAM`, `PRESSBED_ACCESS_AUD` | Both or neither. Turns on Cloudflare Access. |
| `PRESSBED_OWNER_LOGIN`, `PRESSBED_ALLOWED_LOGINS` | The Access email that owns the instance, and who may sign in. |
| `PRESSBED_ALLOW_ANONYMOUS_UPLOADS` | `1` lets an anonymous client upload. |
| `PRESSBED_AUDIT_HMAC_KEY` | Key for the audit actor hash. |
| `PRESSBED_PREVIEW_RENDERER` | Share-card renderer: `pressbed-v3`, `pressbed-v2` or `classic-v1`. |

A bad setting makes every request answer 503 with the reason.
The Worker has no file system, so it reads no `*_FILE` variable. Put secrets in Worker secrets.
The Worker also has no Tailscale and no internet-link service. Those routes answer as disabled.

## Sign-in

The API key works as `Authorization: Bearer <token>`.

With Cloudflare Access on, the Worker verifies the `Cf-Access-Jwt-Assertion` header.
It checks the RS256 signature, issuer, audience and expiry against `https://<team>/cdn-cgi/access/certs`.
A good token stands where the Tailscale header stands on the Node server.
The sign-in page offers it, and a session cookie follows.
A service token maps to `<client-id>@service-token`.
The Worker drops any `Tailscale-User-*` header that a client sends.

To set up Access:

1. Create a self-hosted Access application for your Worker hostname.
2. Copy the application AUD tag and your team domain, `<team>.cloudflareaccess.com`.
3. Run `pnpm dlx wrangler secret put PRESSBED_ACCESS_AUD` and the same for `PRESSBED_ACCESS_TEAM`.
4. Set `PRESSBED_OWNER_LOGIN` to your Access email.

## The write fence

`PRESSBED_READ_ONLY=1` starts the instance fenced. Reads work and every write answers 503.
An admin flips the fence at run time:

```sh
curl -X POST "$BASE/api/admin/read-only" \
  -H "Authorization: Bearer $PRESSBED_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"readOnly": true}'
```

`GET /api/admin/read-only` shows the state.

## Move the data

StatefulMove is a logical snapshot. It works the same on Node and on the Durable Object, in both directions.

1. Fence the source: `POST /api/admin/read-only` with `{"readOnly": true}`.
2. Export: `GET /api/admin/snapshot/export`. The JSON holds every table and every page object as base64, with row counts and SHA-256 sums.
3. Import into a clean target: `POST /api/admin/snapshot/import` with that JSON. The target must be empty, so do not fence it before the import.
4. Read the reply. It is a parity receipt with row counts per table and a SHA-256 per object. A mismatch makes `ok` false.
5. Point traffic at the target. Keep the old instance fenced.

A restore to Node re-stamps `PRAGMA user_version`.
The Worker caps every request body at 100 MiB of JSON. Node accepts up to 512 MiB.

## Tests

`pnpm exec vitest run packages/cloudflare` builds the bundle and runs it in a real workerd through Miniflare.
The tests cover publish, view, share, the fence, Access sign-in and a Node to Durable Object to Node round trip.
