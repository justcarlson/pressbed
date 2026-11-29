"""Pressbed brand constants and pure compatibility helpers.

Pressbed is the new name of Tailplan. Every public name has a canonical
Pressbed form and a legacy Tailplan form. Readers accept both. Writers emit
the canonical form, and emit the legacy form too where old clients need it.

This module uses only the Python 3.9 standard library.
"""
from __future__ import annotations

import os
import sys
from collections.abc import Callable, Mapping
from pathlib import Path

# --- Names -----------------------------------------------------------------

BRAND_NAME = "Pressbed"
CLI_NAME = "pressbed"
LEGACY_BRAND_NAME = "Tailplan"
LEGACY_CLI_NAME = "tailplan"

ENV_PREFIX = "PRESSBED_"
LEGACY_ENV_PREFIX = "TAILPLAN_"

API_KEY_PREFIX = "pb_"
LEGACY_API_KEY_PREFIX = "tp_"
CONNECT_CODE_PREFIX = "pbc_"
LEGACY_CONNECT_CODE_PREFIX = "tpc_"

# --- Page meta names -------------------------------------------------------

UI_META_NAME = "pressbed-ui"
LEGACY_UI_META_NAME = "tailplan-ui"
THEME_META_NAME = "pressbed-theme"
LEGACY_THEME_META_NAME = "tailplan-theme"
CHROME_META_NAME = "pressbed-chrome"
LEGACY_CHROME_META_NAME = "tailplan-chrome"

UI_META_NAMES = (UI_META_NAME, LEGACY_UI_META_NAME)
THEME_META_NAMES = (THEME_META_NAME, LEGACY_THEME_META_NAME)
CHROME_META_NAMES = (CHROME_META_NAME, LEGACY_CHROME_META_NAME)

# --- Files, cookies, clients -----------------------------------------------

DB_FILENAME = "pressbed.db"
LEGACY_DB_FILENAME = "tailplan.db"

SESSION_COOKIE = "pressbed_session"
LEGACY_SESSION_COOKIE = "tailplan_session"
VIEW_COOKIE = "pressbed_view"
LEGACY_VIEW_COOKIE = "tailplan_view"
OIDC_COOKIE = "pressbed_oidc"
LEGACY_OIDC_COOKIE = "tailplan_oidc"

USER_AGENT_PREFIXES = ("pressbed/", "tailplan/", "tailplan-share/")

CONFIG_DIR_NAME = ".pressbed"
LEGACY_CONFIG_DIR_NAME = ".tailplan"

# --- Permanent internal KDF constants --------------------------------------
# These two values MUST NEVER change, even though they still say "tailplan".
# They feed the HMAC key derivation behind session cookies, view tokens and
# OIDC state. A change would make every active session, view token and
# in-flight OIDC login invalid at once. They are not user-visible.

SESSION_SECRET_LABEL = b"tailplan-session-v1"
KDF_PURPOSE_TEMPLATE = "tailplan-{purpose}-v1"

# --- Response headers (RFC 6648: no `X-` prefix) ---------------------------

HEADER_DRAFT_ID = "Pressbed-Draft-Id"
HEADER_DRAFT_VERSION = "Pressbed-Draft-Version"
HEADER_CONTENT_SHA256 = "Pressbed-Content-SHA256"
HEADER_CHROME = "Pressbed-Chrome"

LEGACY_HEADER_DRAFT_ID = "X-Tailplan-Draft-Id"
LEGACY_HEADER_DRAFT_VERSION = "X-Tailplan-Draft-Version"
LEGACY_HEADER_CONTENT_SHA256 = "X-Tailplan-Content-SHA256"
LEGACY_HEADER_CHROME = "X-Tailplan-Chrome"

POSTPLAN_HEADER_DRAFT_ID = "X-Postplan-Draft-Id"
POSTPLAN_HEADER_DRAFT_VERSION = "X-Postplan-Draft-Version"

# --- Environment -----------------------------------------------------------

_WARNED_ENV_SUFFIXES: set[str] = set()


def reset_env_warnings() -> None:
    """Forget which legacy env names already warned. For tests."""
    _WARNED_ENV_SUFFIXES.clear()


def _default_warn(message: str) -> None:
    print(message, file=sys.stderr)


def resolve_env(
    suffix: str,
    *,
    environ: Mapping[str, str] | None = None,
    default: str = "",
    warn: Callable[[str], None] | None = None,
    warned_keys: set[str] | None = None,
) -> str:
    """Read `PRESSBED_<suffix>`, falling back to `TAILPLAN_<suffix>`.

    A missing or empty variable counts as unset. If both are set to different
    values, raise `ValueError` that names both. If only the legacy name is set,
    warn once per suffix and return its value. If neither is set, return
    `default`.
    """
    env = os.environ if environ is None else environ
    new_key = ENV_PREFIX + suffix
    legacy_key = LEGACY_ENV_PREFIX + suffix
    new_value = env.get(new_key, "")
    legacy_value = env.get(legacy_key, "")
    if new_value and legacy_value:
        if new_value != legacy_value:
            raise ValueError(
                f"{new_key} and {legacy_key} are both set to different values; "
                f"unset {legacy_key} or make them match"
            )
        return new_value
    if new_value:
        return new_value
    if legacy_value:
        seen = _WARNED_ENV_SUFFIXES if warned_keys is None else warned_keys
        if suffix not in seen:
            seen.add(suffix)
            (warn or _default_warn)(
                f"{legacy_key} is deprecated; use {new_key} instead"
            )
        return legacy_value
    return default


# --- Paths -----------------------------------------------------------------


def resolve_db_path(data_dir: Path | str) -> Path:
    """Return the database path in `data_dir`.

    A legacy `tailplan.db` is opened in place. Never copy or rename it: it can
    be a live SQLite WAL database.
    """
    base = Path(data_dir)
    primary = base / DB_FILENAME
    if primary.exists():
        return primary
    legacy = base / LEGACY_DB_FILENAME
    if legacy.exists():
        return legacy
    return primary


def resolve_config_dir(home: Path | str | None = None) -> Path:
    """Return the client config directory under `home`, legacy name if only it exists."""
    base = Path(home) if home is not None else Path.home()
    primary = base / CONFIG_DIR_NAME
    try:
        if primary.exists():
            return primary
        legacy = base / LEGACY_CONFIG_DIR_NAME
        if legacy.exists():
            return legacy
    except OSError:
        return primary
    return primary


# --- Cookies, headers, clients ---------------------------------------------


def resolve_cookie(cookies: Mapping[str, str], primary: str, legacy: str) -> str | None:
    """Return the non-empty `primary` cookie, else the non-empty `legacy` one, else None."""
    return cookies.get(primary) or cookies.get(legacy) or None


def draft_response_headers(
    draft_id: str,
    version: int | str,
    *,
    content_sha256: str | None = None,
    chrome: str | None = None,
) -> list[tuple[str, str]]:
    """Return draft headers: canonical `Pressbed-*`, legacy `X-Tailplan-*`, `X-Postplan-*`."""
    version_text = str(version)
    headers = [
        (HEADER_DRAFT_ID, draft_id),
        (HEADER_DRAFT_VERSION, version_text),
    ]
    if content_sha256 is not None:
        headers.append((HEADER_CONTENT_SHA256, content_sha256))
    if chrome is not None:
        headers.append((HEADER_CHROME, chrome))
    headers += [
        (LEGACY_HEADER_DRAFT_ID, draft_id),
        (LEGACY_HEADER_DRAFT_VERSION, version_text),
    ]
    if content_sha256 is not None:
        headers.append((LEGACY_HEADER_CONTENT_SHA256, content_sha256))
    if chrome is not None:
        headers.append((LEGACY_HEADER_CHROME, chrome))
    headers += [
        (POSTPLAN_HEADER_DRAFT_ID, draft_id),
        (POSTPLAN_HEADER_DRAFT_VERSION, version_text),
    ]
    return headers


def is_cli_user_agent(user_agent: str | None) -> bool:
    """Return True when `user_agent` comes from the Pressbed or legacy share CLI."""
    return (user_agent or "").startswith(USER_AGENT_PREFIXES)
