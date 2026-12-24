# Sign-in and roles

For a single operator, create a named key for each client at `/cli/auth`.
Keep the bootstrap token with the administrator.

## Small-team shortcut

For known users, match verified OIDC emails.
Mount separate client and session secrets readable only by the server (mode `0400` or `0600`).

```env
PRESSBED_OIDC_ISSUER=https://id.example.com
PRESSBED_OIDC_CLIENT_ID=pressbed
PRESSBED_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PRESSBED_SESSION_SECRET_FILE=/run/secrets/session_secret
PRESSBED_ADMIN_EMAILS=owner@example.com
PRESSBED_VIEWER_EMAILS=alice@example.com,bob@example.com
```

Admins control the instance and default workspace. Viewers can read the default workspace.
A user outside these lists gets a 403. Check the audit log for `auth.denied`.

## Policy file

For groups, multiple workspaces or auditors, replace both email lists with `PRESSBED_RBAC_POLICY_FILE`.
Start with the [tested policy](../examples/rbac-policy.example.json).
Use `tailscale_login` for a login such as `alice@github`.
Each condition in a rule must match. Overlapping rules grant the highest matching role per workspace.

## Visibility and viewer modes

The default `network` mode lets anyone who can reach a link draft read it.
Use `PRESSBED_VIEWER_AUTH_MODE=session` to require sign-in even for links.
Use `per-draft` for a mix of restricted and link drafts.
Both modes default to workspace visibility. Set `PRESSBED_MAX_VISIBILITY` to limit what authors can grant.
A 404 can mean the reader lacks access.

## OIDC recipes

Register a confidential client with redirect URI `<base URL>/auth/oidc/callback`.
For back-channel logout, register `<base URL>/auth/oidc/backchannel-logout`.
Use the issuer's exact HTTPS URL. Reserve `PRESSBED_OIDC_ALLOW_PRIVATE_ISSUER` for tests.

Use the [small-team settings](#small-team-shortcut) with the following provider changes.

| Provider | Issuer example | Provider setup |
| --- | --- | --- |
| Pocket ID | `https://id.example.com` | Allow the intended groups on the client. |
| Authentik | `https://authentik.example.com/application/o/pressbed/` | Create an application with slug `pressbed`. Keep the default profile mapping for groups. |
| Keycloak | `https://keycloak.example.com/realms/team` | Enable client authentication. Map group membership to `groups` without full paths. Set `PRESSBED_OIDC_SCOPES="openid profile email"` if the client lacks a groups scope. |

## Move to a new issuer

A new issuer gives each user a new subject ID. Verify the identity before linking it to an existing account.
The old sign-in stays valid.

```sh
docker compose exec pressbed pressbed-server link-principal --dry-run \
  --to-iss https://new.example.com --to-sub NEW_SUBJECT \
  --from-iss https://old.example.com --email user@example.com
```

Check the match, then repeat without `--dry-run`.
Use `PRESSBED_OIDC_LINK_EMAILS` only for verified addresses you trust across issuers.

## Connect a client

Open `/connect` after signing in to get a one-time code.
On a device without a browser, run the following command and approve the displayed code on a trusted device.

```sh
pressbed auth login --device --base-url https://pressbed.example.com
```

## Sharing with people

Check the audience with `pressbed share migration-plan` before changing it.
For example, grant read access with `pressbed share migration-plan --grant-email reader@example.com --role viewer`.
Admins and auditors can inspect `GET /api/audit`.
