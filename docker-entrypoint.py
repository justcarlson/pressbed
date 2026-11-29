#!/usr/bin/env python3
import os
import sys
from pathlib import Path

import pressbed_brand


RUNTIME_UID = 10001
RUNTIME_GID = 10001
RUNTIME_DIRECTORY = Path("/run/tailplan")
RUNTIME_TOKEN = RUNTIME_DIRECTORY / "upload-token"
RUNTIME_SESSION_SECRET = RUNTIME_DIRECTORY / "session-secret"
RUNTIME_OIDC_CLIENT_SECRET = RUNTIME_DIRECTORY / "oidc-client-secret"
# Optional settings, by suffix. Each one has a PRESSBED_ name and a legacy TAILPLAN_ name.
# An empty value, such as Compose passes for an unset `${NAME:-}`, means "not set", so the
# server must not see it.
OPTIONAL_SUFFIXES = (
    "PROXY_HOST",
    "PROXY_PORT",
    "TRUST_TAILSCALE_IDENTITY",
    "TAILSCALE_VIEWER",
    "OWNER_LOGIN",
    "ALLOWED_LOGINS",
    "VIEWER_404_LIMIT",
    "REDIRECT_VIEW_BASE_URL",
    "SESSION_SECRET_FILE",
    "SESSION_SECRET",
    "AUDIT_HMAC_KEY",
    "AUTH_MODES",
    "OIDC_ISSUER",
    "OIDC_CLIENT_ID",
    "OIDC_CLIENT_SECRET_FILE",
    "OIDC_SCOPES",
    "OIDC_GROUPS_CLAIM",
    "OIDC_ALLOW_PRIVATE_ISSUER",
    "OIDC_LINK_EMAILS",
    "SESSION_TTL_SECONDS",
    "RBAC_POLICY_FILE",
    "VIEWER_AUTH_MODE",
    "MAX_VISIBILITY",
    "OIDC_CLIENT_SECRET",
)
OPTIONAL_ENVIRONMENT = tuple(
    prefix + suffix
    for suffix in OPTIONAL_SUFFIXES
    for prefix in (pressbed_brand.ENV_PREFIX, pressbed_brand.LEGACY_ENV_PREFIX)
)
# Image defaults. The entrypoint applies one only when neither the PRESSBED_ nor the TAILPLAN_
# name is set. A fixed ENV in the Dockerfile would clash with whichever name the operator uses.
CONTAINER_DEFAULTS = {
    "HOST": "0.0.0.0",
    "PORT": "9127",
    "DATA_DIR": "/var/lib/tailplan",
    "TOKEN_FILE": "/run/secrets/tailplan_upload_token",
    "BASE_URL": "http://127.0.0.1:9127",
}


def drop_empty_optional_environment(environ: "os._Environ[str] | dict[str, str]") -> None:
    for name in OPTIONAL_ENVIRONMENT:
        if name in environ and not environ[name].strip():
            del environ[name]


def resolve(suffix: str, environ: "os._Environ[str] | dict[str, str] | None" = None) -> str:
    """Return the PRESSBED_ or legacy TAILPLAN_ value. Exit with a clear error on a conflict."""
    try:
        return pressbed_brand.resolve_env(suffix, environ=environ)
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc


def set_setting(suffix: str, value: str, environ: "os._Environ[str] | dict[str, str]") -> None:
    """Store a setting under the PRESSBED_ name and remove the legacy name, so they never clash."""
    environ.pop(pressbed_brand.LEGACY_ENV_PREFIX + suffix, None)
    environ[pressbed_brand.ENV_PREFIX + suffix] = value


def apply_container_defaults(environ: "os._Environ[str] | dict[str, str]") -> None:
    for suffix, default in CONTAINER_DEFAULTS.items():
        value = resolve(suffix, environ)
        set_setting(suffix, value or default, environ)


def install_runtime_secret(secret: bytes, destination: Path) -> None:
    """Write a secret that only the runtime user can read."""
    destination.unlink(missing_ok=True)
    descriptor = os.open(
        destination,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o400,
    )
    try:
        remaining = memoryview(secret)
        while remaining:
            remaining = remaining[os.write(descriptor, remaining) :]
        os.fchmod(descriptor, 0o400)
        os.fchown(descriptor, RUNTIME_UID, RUNTIME_GID)
    finally:
        os.close(descriptor)


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("container command is required")

    drop_empty_optional_environment(os.environ)
    apply_container_defaults(os.environ)
    source = Path(resolve("TOKEN_FILE"))
    token = source.read_bytes()
    if not token.strip():
        raise SystemExit("upload token is empty")
    session_source = resolve("SESSION_SECRET_FILE")
    session_secret = b""
    if session_source:
        session_secret = Path(session_source).read_bytes()
        if not session_secret.strip():
            raise SystemExit("session secret is empty")
    oidc_source = resolve("OIDC_CLIENT_SECRET_FILE")
    oidc_secret = b""
    if oidc_source:
        oidc_secret = Path(oidc_source).read_bytes()
        if not oidc_secret.strip():
            raise SystemExit("OIDC client secret is empty")

    RUNTIME_DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(RUNTIME_DIRECTORY, 0, 0)
    os.chmod(RUNTIME_DIRECTORY, 0o700)
    install_runtime_secret(token, RUNTIME_TOKEN)
    if session_secret:
        install_runtime_secret(session_secret, RUNTIME_SESSION_SECRET)
        set_setting("SESSION_SECRET_FILE", str(RUNTIME_SESSION_SECRET), os.environ)
    if oidc_secret:
        install_runtime_secret(oidc_secret, RUNTIME_OIDC_CLIENT_SECRET)
        set_setting("OIDC_CLIENT_SECRET_FILE", str(RUNTIME_OIDC_CLIENT_SECRET), os.environ)
    os.chown(RUNTIME_DIRECTORY, RUNTIME_UID, RUNTIME_GID)

    set_setting("TOKEN_FILE", str(RUNTIME_TOKEN), os.environ)
    os.environ["HOME"] = resolve("DATA_DIR") or "/var/lib/tailplan"
    os.setgroups([])
    os.setgid(RUNTIME_GID)
    os.setuid(RUNTIME_UID)
    os.execvp(sys.argv[1], sys.argv[1:])


if __name__ == "__main__":
    main()
