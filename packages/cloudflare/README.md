# @pressbed/cloudflare

Pressbed on one Cloudflare Worker and one SQLite Durable Object.
The Durable Object keeps metadata and page objects in SQLite (`blob_objects`, 1 MiB chunks).
No R2 bucket is required. An optional R2 binding named `BLOBS` moves page objects there.

Read [Cloudflare deployment](../../docs/cloudflare.md) for the full guide.

## Build and run

```sh
pnpm --filter @pressbed/cloudflare build   # writes dist/worker.js
pnpm dlx wrangler secret put PRESSBED_TOKEN # in packages/cloudflare
pnpm dlx wrangler dev                       # in packages/cloudflare
pnpm dlx wrangler deploy
```

The build bakes the web assets, themes and UI chunks into the bundle.
It puts a read-only `node:fs` in front of them and stubs the Node-only seams (`node:dns`, `@effect/platform-node` and the Node store layer).
`src/worker.ts` is the entry. `PressbedDO` is the only class.

## Settings

Set these as Worker secrets or vars. Each `PRESSBED_*` name also reads as `TAILPLAN_*`.

| Name                                              | Use                                                           |
| ------------------------------------------------- | ------------------------------------------------------------- |
| `PRESSBED_TOKEN`                                  | Required. The admin API key.                                  |
| `PRESSBED_SESSION_SECRET`                         | Optional. Must differ from the token.                         |
| `PRESSBED_BASE_URL`                               | Public origin, such as `https://pressbed.example.com`.        |
| `PRESSBED_READ_ONLY`                              | `1` starts fenced: reads work, writes answer 503.             |
| `PRESSBED_ACCESS_TEAM`, `PRESSBED_ACCESS_AUD`     | Both or neither. Turns on Cloudflare Access.                  |
| `PRESSBED_OWNER_LOGIN`, `PRESSBED_ALLOWED_LOGINS` | The Access email that owns the instance, and who may sign in. |

A bad setting answers every request with 503 and the reason.

## Sign-in

The API key works as `Authorization: Bearer <token>`.
With Access on, the Worker verifies `Cf-Access-Jwt-Assertion` (RS256, issuer, audience, expiry) against `https://<team>/cdn-cgi/access/certs`.
A good token stands where the Tailscale header stands on Node. The sign-in page offers it, and a session cookie follows.
A service token maps to `<client-id>@service-token`.
The Worker drops any `Tailscale-User-*` header that a client sends.

## Move the data (StatefulMove)

1. Fence the source: `POST /api/admin/read-only` with `{"readOnly": true}`.
2. Export: `GET /api/admin/snapshot/export`.
3. Import into a clean target: `POST /api/admin/snapshot/import` with that JSON. The target must be empty.
4. Check the parity receipt. A mismatch makes `ok` false.
5. Point traffic at the target. Fence the old one for good.

Node and the Durable Object use the same format both ways.

## Tests

`pnpm exec vitest run packages/cloudflare` builds the bundle and runs it in real workerd through Miniflare.
