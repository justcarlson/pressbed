# Sign-in and roles

Keep the bootstrap token private. Issue client keys at `/cli/auth`.

## Small-team shortcut

Use verified emails. Mount server-only secrets with mode `0400` or `0600`.

```env
PRESSBED_OIDC_ISSUER=https://id.example.com
PRESSBED_OIDC_CLIENT_ID=pressbed
PRESSBED_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PRESSBED_SESSION_SECRET_FILE=/run/secrets/session_secret
PRESSBED_ADMIN_EMAILS=owner@example.com
PRESSBED_VIEWER_EMAILS=alice@example.com,bob@example.com
```

Admins control the instance and default workspace. Viewers read that workspace.
Other users get 403. See `auth.denied`.

## Policy file

Replace both email lists with `PRESSBED_RBAC_POLICY_FILE`.
See the [group policy](../examples/rbac-policy.example.json). Use `tailscale_login` for logins like `alice@github`.
All conditions must match. The highest matching role wins per workspace.

## Personal workspaces on Node

Use [personal policies](../examples/personal-workspaces.example.json) with verified OIDC emails.
Disable anonymous uploads and `PRESSBED_OIDC_LINK_EMAILS`.
Revoke internet links before binding accounts by issuer and subject.
Only owners read personal drafts. Maintain with the bootstrap bearer.
Enrollment keeps group-only rules, except instance-role groups. Unbound members need a current grant.
`--owner-login` is ignored: that login cannot read `local` drafts. Bind the owner's subject to `local` first or keep the owner API key.

Automatic creation requires a group and [grant](../examples/personal-grants.example.json).
Replace grants atomically before expiry (Unix seconds). Remove withdrawn grants. Use fresh IDs and new keys after renewed consent.
On fixed bindings, `group` and `required_groups` limit [MCP delegation](mcp.md#keys-and-scopes) only.

Validate with `pressbed-server check-policy`. Existing accounts need zero `check-bindings` issues.

## Visibility and viewer modes

In `network` mode anyone with a link draft URL can read it.
Set `PRESSBED_VIEWER_AUTH_MODE` to `session` for sign-in or `per-draft` for mixed access.
Both default to workspace visibility. Cap sharing with `PRESSBED_MAX_VISIBILITY`. Denials can return 404.

## OIDC recipes

Register a confidential client at the exact HTTPS issuer.
Use `<base URL>/auth/oidc/callback` and `<base URL>/auth/oidc/backchannel-logout`.
Reserve `PRESSBED_OIDC_ALLOW_PRIVATE_ISSUER` for tests.

- Pocket ID (`https://id.example.com`) — allow the intended groups.
- Authentik (`https://authentik.example.com/application/o/pressbed/`) — use slug `pressbed` and default group mapping.
- Keycloak (`https://keycloak.example.com/realms/team`) — enable client authentication. Map short group names to `groups`. Without a groups scope set `PRESSBED_OIDC_SCOPES="openid profile email"`.

## Move to a new issuer

Verify the new subject before linking. The old principal stays linked.

```sh
docker compose exec pressbed pressbed-server link-principal --dry-run \
  --to-iss https://new.example.com --to-sub NEW_SUBJECT \
  --from-iss https://old.example.com --email user@example.com
```

Verify, then omit `--dry-run`. Use email linking only with trusted issuers outside personal policies.

## Connect a client

Get a code at `/connect` or approve this login on a trusted device.

```sh
pressbed auth login --device --base-url https://pressbed.example.com
```

## Sharing with people

Check `pressbed share migration-plan` before `pressbed share migration-plan --grant-email reader@example.com --role viewer`.
Outside personal policies, admins and auditors can inspect `GET /api/audit`.
