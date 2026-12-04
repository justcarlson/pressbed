# @pressbed/cloudflare

Pressbed on one Cloudflare Worker and one Durable Object. The Durable Object's SQLite holds the
metadata and the page objects (`blob_objects`, 1 MiB chunks). No R2 bucket is needed. An optional
R2 binding named `BLOBS` moves the page objects there.

## Build and run

```sh
pnpm --filter @pressbed/cloudflare build   # writes dist/worker.js
wrangler dev                               # in packages/cloudflare
wrangler deploy
```

The build bakes the web assets, themes and UI chunks into the bundle and stands a read-only
`node:fs` in front of them. It stubs the Node-only seams (`node:dns`, `@effect/platform-node`, the
Node store layer). `src/worker.ts` is the entry; `PressbedDO` is the only class.

## Settings

Set these as Worker secrets or vars. Each `PRESSBED_*` name also reads as `TAILPLAN_*`.

| Name                                              | Use                                                           |
| ------------------------------------------------- | ------------------------------------------------------------- |
| `PRESSBED_TOKEN`                                  | Required. The admin API key.                                  |
| `PRESSBED_SESSION_SECRET`                         | Optional. Must differ from the token.                         |
| `PRESSBED_BASE_URL`                               | Public origin, for example `https://pressbed.example.com`.    |
| `PRESSBED_READ_ONLY`                              | `1` starts fenced: reads served, writes answer 503.           |
| `PRESSBED_ACCESS_TEAM`, `PRESSBED_ACCESS_AUD`     | Both or neither. Turns on Cloudflare Access.                  |
| `PRESSBED_OWNER_LOGIN`, `PRESSBED_ALLOWED_LOGINS` | The Access email that owns the instance, and who may sign in. |

A bad setting answers every request with 503 and the reason.

## Sign-in

- The API key works as `Authorization: Bearer <token>`.
- With Access on, the Worker verifies `Cf-Access-Jwt-Assertion` (RS256, issuer, audience, expiry)
  against `https://<team>/cdn-cgi/access/certs`. A good token stands where the Tailscale header
  stands on Node: `/auth/sign-in` offers it, and the session cookie follows. A service token maps
  to `<client-id>@service-token`. The Worker drops any client-sent `Tailscale-User-*` header.

## Move the data (StatefulMove)

1. Fence the source: `POST /api/admin/read-only` with `{"readOnly": true}`.
2. Export: `GET /api/admin/snapshot/export`. The JSON holds every table and every page object as
   base64, with a manifest of row counts and SHA-256 sums.
3. Import into a clean target: `POST /api/admin/snapshot/import` with that JSON. The target must be
   empty, so do not toggle its fence before the import. The reply is a parity receipt: row counts
   per table and SHA-256 per object. A mismatch makes `ok` false.
4. Point traffic at the target. Fence the old one for good.

Node and the Durable Object use the same format both ways. A restore to Node re-stamps
`PRAGMA user_version`.

## Tests

`pnpm exec vitest run packages/cloudflare` builds the bundle and runs it in real workerd through
Miniflare: publish, view, share, the fence, Access sign-in, and the Node → Durable Object → Node
round trip.
