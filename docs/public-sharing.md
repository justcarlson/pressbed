# Public sharing

Public sharing puts a page on the internet from your private server.
It uses static hosting on Cloudflare Pages, so it costs $0 on the free plan.
Your Pressbed server is not reachable from the internet. It only pushes finished files to Pages.

The Worker deployment has no public sharing. Use the Node or Docker server.

## Two modes

| Mode | Host | What the reader gets |
| --- | --- | --- |
| End-to-end encrypted | `s` host | A link with the key in the URL fragment. Pages are encrypted before upload. |
| True public | `share` host | A plain page that anyone can read. No encryption. |

In the encrypted mode, Cloudflare never sees the page text. The key stays in the fragment, which browsers do not send.
In the true public mode, the page is plain text on a static host. Treat it as published to the world.
A share has a time to live. The default is 14 days and the longest is 90 days.

Each share is signed with an Ed25519 key. The reader's browser or the `open` command checks the signature.

## Set up

You need a Cloudflare account, a Pages project and a domain on Cloudflare.

1. Create a Pages project, for example `pressbed-share`.
2. Create an API token that can edit Pages for that account.
3. Make a signing key with `keygen --out <folder>`. Run it from a checkout, as shown in the publish section.
4. Save both secrets in files with mode `0600`.
5. Set the variables below and restart the server.

```sh
PRESSBED_PUBLIC_HOST=share.example.com
PRESSBED_PUBLIC_CF_ACCOUNT_ID=<account id>
PRESSBED_PUBLIC_CF_PROJECT=pressbed-share
PRESSBED_PUBLIC_CF_TOKEN_FILE=/run/secrets/cf_pages_token
PRESSBED_PUBLIC_SIGNING_KEY_FILE=/run/secrets/public_signing_key
PRESSBED_PUBLIC_SWEEP_INTERVAL=15m
```

The account, project, token file, signing key file and a host are required together.
With none of them set, public sharing is off. A partial set stops the server at start.
A secret file must be a regular file with no group or other permission bit.

`PRESSBED_PUBLIC_HOST` serves both the `s` and `share` hosts.
Set `PRESSBED_PUBLIC_HOST_S` or `PRESSBED_PUBLIC_HOST_SHARE` to use a different host for one of them.

## Variables

| Variable | Purpose |
| --- | --- |
| `PRESSBED_PUBLIC_HOST`, `_HOST_S`, `_HOST_SHARE` | Hosts of the share pages. |
| `PRESSBED_PUBLIC_CF_ACCOUNT_ID`, `_CF_PROJECT` | Cloudflare account and Pages project. |
| `PRESSBED_PUBLIC_CF_TOKEN_FILE` | File with the Cloudflare API token. |
| `PRESSBED_PUBLIC_SIGNING_KEY_FILE` | File with the Ed25519 signing key. |
| `PRESSBED_PUBLIC_SIGNING_KID` | Key id. Derived from the key when unset. |
| `PRESSBED_PUBLIC_PUBLIC_KEYS_FILE` | Earlier public keys that stay valid after a key rotation. |
| `PRESSBED_PUBLIC_SANDBOX_ORIGIN` | Origin of the cross-origin sandbox runner. |
| `PRESSBED_PUBLIC_ALIAS_HOSTS` | Extra hosts that redirect to the canonical share host. |
| `PRESSBED_PUBLIC_SCANNER_RULES_FILE` | Extra scanner rules. |
| `PRESSBED_PUBLIC_STATE_DIR` | Folder of the share ledger. Default is `public-share` in the data folder. |
| `PRESSBED_PUBLIC_SWEEP_INTERVAL` | Expiry sweep: seconds, or a count with `s`, `m` or `h`. From 1 minute to 7 days. Off when unset. |

## Scripts in shared pages

A page with embedded JavaScript must not run on your share host. Pressbed runs it in a cross-origin sandbox instead.
The sandbox is a separate static origin, such as `https://pressbed-sandbox.pages.dev`.
It has no cookies, no storage and no access to the parent page.
Deploy it once with `pressbed-public deploy-sandbox <project>`, then set `PRESSBED_PUBLIC_SANDBOX_ORIGIN` to its origin.

Set `PRESSBED_PUBLIC_ALIAS_HOSTS` when you have moved to a new canonical host.
Each alias host redirects to the canonical share host, so old links keep working.

## The secret scanner

Every share is scanned before it leaves your machine. The scanner fails closed.
If a rule file cannot be read or a pattern is invalid, nothing is published.

- Credential rules block keys, tokens and passwords. No override exists.
- Topology rules block private hosts, internal addresses and home paths.
- A true public share allows no override at all.
- An encrypted share may allow one topology finding with its exact token, `<rule>:<hash8>`.

A finding names the rule, a short hash, the line and the page. It never holds the matched value.
Add your own patterns with `PRESSBED_PUBLIC_SCANNER_RULES_FILE`. The file holds `{ "rules": [...] }`.
Each rule has an `id`, a `kind` and either a `pattern` or a `literal`.

## Publish, revoke and sweep

The dashboard has a Share action on each draft. An admin or the owner of the draft can use it.
The `pressbed-public` command line has the same actions.
It reads `~/.config/pressbed-public/config.json` (or `--config` / `PRESSBED_PUBLIC_CONFIG`), not `PRESSBED_PUBLIC_*`.
Pass tokens via `CF_PAGES_API_TOKEN` or `CLOUDFLARE_API_TOKEN`.
Set account and project via `CF_PAGES_ACCOUNT_ID`, `CF_PAGES_PROJECT_NAME`, `config.json`, or `0600` sibling files.
The Docker image does not include it. Run it from a checkout with `pnpm install` done:

```sh
alias pressbed-public='node packages/public-share/src/bin.ts'
pressbed-public publish-public ./plan.html --ttl 14d --i-approve-public-sharing
pressbed-public publish-public ./plan.html --public --i-approve-public-sharing
pressbed-public list-public
pressbed-public revoke-public <share-id>
pressbed-public sweep-expired
```

Every publish needs `--i-approve-public-sharing`. Never share a draft without the approval of its owner.
Without `--public`, the command seals the page and prints a link that ends in `#k=KEY`.

A revocation takes a share down in three steps: it writes a tombstone, deletes old deployments, and checks the live host.
A revocation that cannot finish stays pending. The next sweep finishes it.
The sweep expires shares that are due and finishes pending revocations.
`PRESSBED_PUBLIC_SWEEP_INTERVAL` runs it inside the server. You can also run `sweep-expired` from a systemd timer.
Add `--prom-file` to write Prometheus metrics for the sweep.

## Open and export

`pressbed-public open <url>` fetches a share, checks the signature and decrypts it on your machine.
`pressbed-public export-capsule` writes an offline encrypted `.html` file. The command prints the key apart from the file.
