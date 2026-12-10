# Sign-in and roles

Pressbed has three ways to decide who can sign in and what they can do.
Pick the smallest one that fits.

| Need | Use |
| --- | --- |
| One person, or a few keys. | The upload token and named keys. No setup. |
| A small team with known emails. | `PRESSBED_ADMIN_EMAILS` and `PRESSBED_VIEWER_EMAILS`. |
| Groups, workspaces or auditors. | `PRESSBED_RBAC_POLICY_FILE`. |

The two email lists and a policy file exclude each other. Setting both stops the server at start.
Email rules need OIDC sign-in, because Pressbed matches only a verified email address.

## Small-team shortcut

Set two comma-separated lists of emails:

```sh
PRESSBED_OIDC_ISSUER=https://id.example.com
PRESSBED_OIDC_CLIENT_ID=pressbed
PRESSBED_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PRESSBED_SESSION_SECRET_FILE=/run/secrets/session_secret
PRESSBED_ADMIN_EMAILS=owner@example.com
PRESSBED_VIEWER_EMAILS=alice@example.com,bob@example.com
```

An admin gets the instance `admin` role and `admin` on the default workspace.
A viewer gets `viewer` on the default workspace.
An email on both lists keeps the higher role.
A sign-in with no listed email gets `403`, and the audit log records `auth.denied`.
Each address must have a dotted domain. An address such as `alice@github` is a Tailscale login, not an email.

## Policy file

For groups and several workspaces, write a policy file and point `PRESSBED_RBAC_POLICY_FILE` at it.
[examples/rbac-policy.example.json](../examples/rbac-policy.example.json) is a valid starter. A test keeps it valid.

```json
{
  "default_workspace": "team",
  "rules": [
    { "match": { "email": "owner@example.com" }, "instance_role": "admin", "workspaces": { "team": "admin" } },
    { "match": { "group": "staff" }, "workspaces": { "team": "editor" } },
    { "match": { "group": "readers" }, "workspaces": { "team": "viewer" } },
    { "match": { "group": "auditors" }, "instance_role": "auditor" },
    { "match": { "tailscale_login": "alice@github" }, "workspaces": { "team": "viewer" } }
  ]
}
```

Each rule has a `match` with one or more of `group`, `email` and `tailscale_login`. All named parts must match.
A rule can set `instance_role`, `workspaces`, `default_workspace` and `display_name`.
Pressbed merges every matching rule and keeps the highest role per workspace.
An unknown field makes the whole file invalid. The server then refuses to start.

Workspace roles are `viewer`, `editor` and `admin`. Instance roles are `admin` and `auditor`.
The bootstrap upload token has the `admin` role. A named key has the roles of its account, and no more.

## Visibility and viewer modes

Each draft has one of four visibilities:

| Visibility | Readers |
| --- | --- |
| `private` | The owner, editors, and people or groups with a grant. |
| `workspace` | Members of the draft's workspace, plus grants. |
| `authenticated` | Any signed-in user. |
| `link` | Anyone who can reach the URL, except in `session` mode. |

`PRESSBED_VIEWER_AUTH_MODE` sets the default visibility and the sign-in rule.
`network` defaults to `link`. `per-draft` and `session` default to `workspace`.
`session` asks for a sign-in on every draft.
`PRESSBED_MAX_VISIBILITY` caps the widest visibility that any draft can have.
A signed-in reader with no access gets `404`, so the draft stays hidden.

## OIDC recipes

Register `<base URL>/auth/oidc/callback` as the redirect URI.
Register `<base URL>/auth/oidc/backchannel-logout` as the back-channel logout URI, if the provider supports it.
Use a confidential client, and keep the secret in a file with mode `0400` or `0600`.
OIDC also requires `PRESSBED_SESSION_SECRET_FILE` or `PRESSBED_SESSION_SECRET` at start.
`PRESSBED_OIDC_SCOPES` defaults to `openid profile email groups`. `PRESSBED_OIDC_GROUPS_CLAIM` defaults to `groups`.
Setting an issuer turns on OIDC. The default sign-in modes are then `oidc` and `api_key`.

### Pocket ID

1. In Pocket ID, create an OIDC client named Pressbed with the callback URL above.
2. Copy the client ID and secret.
3. Create user groups, and allow them on the client.

```sh
PRESSBED_OIDC_ISSUER=https://id.example.com
PRESSBED_OIDC_CLIENT_ID=<client id>
PRESSBED_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PRESSBED_SESSION_SECRET_FILE=/run/secrets/session_secret
```

### Authentik

1. Create an OAuth2/OpenID provider and an application with the slug `pressbed`.
2. Use a confidential client and the callback URL above.
3. Keep the default scope mappings. Authentik returns a `groups` claim with the `profile` mapping.

```sh
PRESSBED_OIDC_ISSUER=https://authentik.example.com/application/o/pressbed/
PRESSBED_OIDC_CLIENT_ID=<client id>
PRESSBED_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PRESSBED_SESSION_SECRET_FILE=/run/secrets/session_secret
```

### Keycloak

1. Create a client with client authentication on and the callback URL above.
2. Add a group membership mapper to the client. Set the token claim name to `groups` and turn off the full group path.
3. Keycloak refuses a scope that the client does not have, so drop `groups` from the scopes.

```sh
PRESSBED_OIDC_ISSUER=https://keycloak.example.com/realms/<realm>
PRESSBED_OIDC_CLIENT_ID=pressbed
PRESSBED_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret
PRESSBED_SESSION_SECRET_FILE=/run/secrets/session_secret
PRESSBED_OIDC_SCOPES="openid profile email"
```

The issuer must use HTTPS. `PRESSBED_OIDC_ALLOW_PRIVATE_ISSUER=1` allows a private address or plain HTTP. Use it only for tests.

## Move to a new issuer

A new issuer gives users new subject IDs, so they would get new accounts.
`link-principal` points the new sign-in at the old account. The old sign-in keeps working.

```sh
docker compose exec pressbed pressbed-server link-principal \
  --to-iss https://new.example.com --to-sub NEW_SUBJECT \
  --from-iss https://old.example.com --email user@example.com
```

Use `--account-id ID` in place of `--from-iss` and `--email` when you know the account.
Add `--dry-run` to check first. Exit code 0 means linked or already linked.
`PRESSBED_OIDC_LINK_EMAILS` lists verified emails whose first sign-in may link to an existing account.

## Connect a client

The `/connect` page gives an agent a one-time code. Open it on your server after you sign in.
The code expires after 10 minutes.

```sh
npx -y github:justcarlson/pressbed connect https://pressbed.example.com --code <code>
```

The client saves a named key for that server.

For a device without a browser, use the device-code flow:

```sh
pressbed auth login --device --base-url https://pressbed.example.com
```

The command prints a link and a code. Open the link, check the code and approve.
The client then saves a new key that expires after 90 days.

## Sharing with people

Share a draft with a grant:

```sh
pressbed share migration-plan --grant-email reader@example.com --grant-tailscale alice@github
```

Grant types are `email`, `tailscale_login`, `group` and `workspace`. A grant gives `viewer` or `editor`.
Admins and auditors can read the audit log at `GET /api/audit`.
The server also writes each event to standard output as one JSON line.
