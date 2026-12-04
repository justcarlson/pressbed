# Pressbed

Private pages for what your agents write.

Pressbed is a self-hosted, private-first static document and artifact publisher for coding agents and engineering teams.
Agents publish plans, reports, Markdown files, text files, and static HTML files.
Pressbed returns a private URL that only the right people can open.
Pressbed works with Tailscale Serve.
Pressbed is not made by or affiliated with Tailscale.

## Quick start

```sh
npx pressbed init
npx pressbed connect https://pressbed.<your-tailnet>.ts.net
pressbed upload report.html
pressbed ui bundle report.html -o report.out.html
```

`uvx pressbed` and `pip install pressbed` also work.
`init` writes a Docker Compose scaffold with a Tailscale sidecar.
`connect` saves a named key for your server.
`upload` publishes a file and prints its URL.
`ui bundle` builds one standalone page with the Pigment color system.

Read [SUPPORT.md](SUPPORT.md) for support information and [CHANGELOG.md](CHANGELOG.md) for release changes.

## Install a forced-command SSH publisher account


Start the Pressbed server before you create the publisher account.
Create a dedicated SSH key for the publisher.
Run this command to install the publisher account:

```sh
sudo ./install-ssh-publisher.sh \
  --public-key-file ./tailplan-publisher.pub
```

Pass `--token-file`, `--env-file`, and `--share-command` when the server uses other paths.

The installer creates a dedicated `tailplan-publisher` account by default.
The installer installs the forced-command guard.
The installer copies the upload token only to the dedicated publisher account on the server.
The installer copies the selected local publisher to `/usr/local/libexec/tailplan-share`.
The installed copy is root-owned and has mode `0755`.
The forced-command guard uses the installed copy.
It does not execute the source below the operator home.
The installer sets the publisher account password field to `*`.
No password can produce this value.
OpenSSH can still use the configured public key because the account is not locked.
The installer does not change the OpenSSH password-authentication policy.
Run `./install-ssh-publisher.sh --help` for account and path overrides.
Run the same SSH publisher installer command after every Pressbed upgrade.
The normal Pressbed installer does not update the isolated local publisher.
Complete this step before the next forced-command publication.

The installer writes this forced-command key form:

```text
restrict,command="/usr/local/libexec/tailplan-publish-guard" <key-type> <public-key>
```

Do not copy the upload token to a workstation.
Disable forwarding, terminal access, and agent forwarding for the key.

The guard must validate `SSH_ORIGINAL_COMMAND` without a shell evaluation.
The guard must allow only these command forms:

```text
mktemp -d /tmp/tailplan-upload.XXXXXXXX
scp -t /tmp/tailplan-upload.<eight-allowed-characters>/<allowed-filename>
tailplan-share [--files-json] /tmp/tailplan-upload.<eight-allowed-characters>/<allowed-filename> [validated publish options]
tailplan-share check [staged file or --files-json] [--slug <slug>] [--json]
tailplan-share download <ref> --print-source
tailplan-share <list|whoami|themes|typography|history|disable|enable|delete|favorite|unfavorite|keys> [validated args]
tailplan-share share <ref> [validated sharing options] [--json]
rm -rf -- /tmp/tailplan-upload.<eight-allowed-characters>
```

The guard must reject every other command.
The guard must accept only the shown temporary path prefix.
The guard must reject path traversal and extra arguments.
The `scp -O` option keeps uploads on the forced-command SCP path.

## Remove the remote client


Run `./install-client.sh` again from a verified release to upgrade the remote client.
Remove the remote client files:

```sh
./install-client.sh --uninstall
```

The remote client removal does not remove server data or credentials.

Remove the default forced-command publisher account from its server:

```sh
sudo userdel --remove tailplan-publisher
sudo rm -f /usr/local/libexec/tailplan-publish-guard
sudo rm -f /usr/local/libexec/tailplan-share
sudo rm -f /etc/tailplan-publisher.json
```

Use the configured account name when the publisher installation used an override.
This removal does not remove the upload token on the Pressbed server or drafts.

## Development

Run `pnpm run check` for the server packages.

## License

Pressbed uses the MIT License.
Read [LICENSE](LICENSE) for the legal terms.
