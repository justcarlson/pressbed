# Public sharing

The Node server can publish a static snapshot to Cloudflare Pages while the server stays private.
The Worker deployment cannot publish these snapshots.

## Two modes

Get the owner's explicit approval for the content and audience before publishing.
By default the reader needs the full encrypted link, including the key after `#k=`.
Keep that link out of logs and public channels.
With `--public`, anyone can read the page. Revocation cannot recall copies.

## Set up

Create a Pages project, attach your domain and issue a token scoped to edit Pages for that account.
On the operator's machine, generate a signing key and local config.

```sh
pressbed public init --host share.example.com --cf-account-id ACCOUNT_ID --cf-project pressbed-share
```

For dashboard sharing, mount the signing key and Pages token as separate files readable only by the server (mode `0600`).
Use the generated settings with the real account ID and mount paths, then restart the server.
For example, this setup checks for expired shares every 15 minutes.

```env
PRESSBED_PUBLIC_HOST=share.example.com
PRESSBED_PUBLIC_CF_ACCOUNT_ID=ACCOUNT_ID
PRESSBED_PUBLIC_CF_PROJECT=pressbed-share
PRESSBED_PUBLIC_CF_TOKEN_FILE=/run/secrets/cf_pages_token
PRESSBED_PUBLIC_SIGNING_KEY_FILE=/run/secrets/public_signing_key
PRESSBED_PUBLIC_SIGNING_KID=k1
PRESSBED_PUBLIC_SWEEP_INTERVAL=15m
```

Leave the entire group unset to disable sharing.
For split hosts, key rotation and aliases, see the [environment reference](../packages/core/env-contract.json).

## Scripts in shared pages

Never run embedded scripts on the share origin.
Deploy a separate sandbox with the command printed by `public init`.
Set `PRESSBED_PUBLIC_SANDBOX_ORIGIN` to its HTTPS origin.
Keep cookies and other applications off that origin.

## The secret scanner

Review the exact files before publishing. The scanner can miss sensitive context.
If it blocks a page, use the rule, page and line to remove the finding.
Never override a credential finding. Public pages permit no overrides.
Extra rules live in `PRESSBED_PUBLIC_SCANNER_RULES_FILE`. An unreadable or invalid file blocks publication.

## Publish, revoke and sweep

Use Share on the dashboard, or use the CLI with its own config and `CF_PAGES_API_TOKEN` in the environment.
The CLI reads `~/.config/pressbed-public/config.json` by default. Keep the config, signing key and share ledger together.
Run revocation and sweeps against the ledger that created the share.

```sh
pressbed publish-public plan.html --ttl 14d --i-approve-public-sharing
pressbed list-public
pressbed revoke-public SHARE_ID
pressbed sweep-expired
```

Schedule sweeps for CLI shares. Server sweeps are off unless configured.
Check that revocation finishes. A pending revocation needs another sweep.

## Open and export

Use `pressbed open --url-stdin` to keep the URL out of shell history.
For offline delivery, run `pressbed export-capsule plan.html` and send the key separately.
