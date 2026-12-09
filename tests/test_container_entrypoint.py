"""Check `docker-entrypoint.sh` in POSIX sh: settings, secret staging, and the privilege drop."""
from __future__ import annotations

import stat
import subprocess
from pathlib import Path

import pytest

from entrypoint_harness import (
    Run,
    PRODUCTION_CONSTANTS,
    SCRIPT,
    constants,
    run_entrypoint,
    secret,
)

COMMAND = ("pressbed-server", "--flag", "two words")


@pytest.fixture
def token(tmp_path: Path) -> Path:
    return secret(tmp_path, "upload-token-source", "tok-1234567890\n")


def base(token: Path, **extra: str) -> dict[str, str]:
    return {"PRESSBED_TOKEN_FILE": str(token), **extra}


def test_script_is_posix_sh_and_executable() -> None:
    text = SCRIPT.read_text()
    assert text.startswith("#!/bin/sh\n")
    assert "\nset -eu\n" in text
    assert SCRIPT.stat().st_mode & 0o111
    for bashism in ("[[", "local ", "${!", "<<<", "declare ", "source "):
        assert bashism not in text, bashism
    subprocess.run(["sh", "-n", str(SCRIPT)], check=True)


def test_runtime_user_and_folder_are_fixed_in_the_script() -> None:
    text = SCRIPT.read_text()
    assert constants(text) == PRODUCTION_CONSTANTS
    # No setting may change the user, the group, or the folder.
    assert "${RUNTIME_" not in text and "${STAGING_OWNER" not in text
    assert "--reuid=\"$RUNTIME_UID\" --regid=\"$RUNTIME_GID\" --clear-groups --" in text
    assert text.rstrip().splitlines()[-1].startswith("exec setpriv ")


def test_a_command_is_required(tmp_path: Path, token: Path) -> None:
    result = run_entrypoint(tmp_path, base(token))
    assert result.returncode == 1
    assert "container command is required" in result.stderr
    assert not result.started


# The script resolves these itself, so a blank value under either name means "not set" here.
BLANK = ("", " ", "\t ", "  \n")
RESOLVED_BY_SCRIPT = ("HOST", "PORT", "DATA_DIR", "BASE_URL", "SESSION_SECRET_FILE",
                      "OIDC_CLIENT_SECRET_FILE", "PUBLIC_CF_TOKEN_FILE", "PUBLIC_SIGNING_KEY_FILE")


@pytest.mark.parametrize("as_root", [True, False])
def test_blank_settings_that_the_script_resolves_count_as_unset(tmp_path: Path, token: Path, as_root: bool) -> None:
    environ = base(token)
    for index, suffix in enumerate(RESOLVED_BY_SCRIPT):
        for prefix in ("PRESSBED_", "TAILPLAN_"):
            environ[prefix + suffix] = BLANK[index % 4]
    environ["TAILPLAN_HOST"] = "127.0.0.1"
    result = run_entrypoint(tmp_path, environ, *COMMAND, as_root=as_root)
    assert result.returncode == 0, result.stderr
    seen = result.environment
    assert seen["PRESSBED_HOST"] == "127.0.0.1" and "TAILPLAN_HOST" not in seen
    assert seen["PRESSBED_PORT"] == "9127"
    assert seen["PRESSBED_BASE_URL"] == "http://127.0.0.1:9127"
    assert seen["PRESSBED_DATA_DIR"] == seen["HOME"] == "/var/lib/tailplan"
    for suffix in ("SESSION_SECRET_FILE", "OIDC_CLIENT_SECRET_FILE", "PUBLIC_CF_TOKEN_FILE",
                   "PUBLIC_SIGNING_KEY_FILE"):
        # A blank value stays blank: nothing is staged, and the server trims it to "not set".
        for prefix in ("PRESSBED_", "TAILPLAN_"):
            assert seen.get(prefix + suffix, "").strip() == "", prefix + suffix
    assert staged_files(result) == (["upload-token"] if as_root else [])


def staged_files(result: Run) -> list[str]:
    """Names in the runtime folder. A root start may create the folder and leave it empty."""
    return sorted(path.name for path in result.runtime.iterdir()) if result.runtime.exists() else []


def test_a_blank_setting_that_the_server_resolves_passes_through_unchanged(tmp_path: Path, token: Path) -> None:
    """The server trims every value and treats a blank one as unset, so the script keeps out of it."""
    environ = base(token, PRESSBED_OWNER_LOGIN=" ", TAILPLAN_AUTH_MODES="\t", PRESSBED_ADMIN_EMAILS="")
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    seen = result.environment
    assert seen["PRESSBED_OWNER_LOGIN"] == " "
    assert seen["TAILPLAN_AUTH_MODES"] == "\t"
    assert seen["PRESSBED_ADMIN_EMAILS"] == ""


def test_defaults_apply_only_when_neither_name_is_set(tmp_path: Path, token: Path) -> None:
    result = run_entrypoint(tmp_path, {"PRESSBED_TOKEN_FILE": str(token)}, *COMMAND)
    assert result.returncode == 0, result.stderr
    seen = result.environment
    assert seen["PRESSBED_HOST"] == "0.0.0.0"
    assert seen["PRESSBED_PORT"] == "9127"
    assert seen["PRESSBED_DATA_DIR"] == "/var/lib/tailplan"
    assert seen["PRESSBED_BASE_URL"] == "http://127.0.0.1:9127"
    assert seen["HOME"] == "/var/lib/tailplan"
    assert not [name for name in seen if name.startswith("TAILPLAN_")]


def test_explicit_values_win_under_either_name(tmp_path: Path, token: Path) -> None:
    environ = {
        "TAILPLAN_TOKEN_FILE": str(token), "TAILPLAN_HOST": "127.0.0.1",
        "PRESSBED_PORT": "9300", "PRESSBED_DATA_DIR": str(tmp_path / "data"),
        "TAILPLAN_BASE_URL": "https://pods.example.test",
    }
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    seen = result.environment
    assert seen["PRESSBED_HOST"] == "127.0.0.1"
    assert seen["PRESSBED_PORT"] == "9300"
    assert seen["PRESSBED_BASE_URL"] == "https://pods.example.test"
    assert seen["PRESSBED_DATA_DIR"] == seen["HOME"] == str(tmp_path / "data")
    assert not [name for name in seen if name.startswith("TAILPLAN_")]
    assert "TAILPLAN_HOST is deprecated; use PRESSBED_HOST instead" in result.stderr


def test_matching_values_under_both_names_are_accepted(tmp_path: Path, token: Path) -> None:
    environ = base(token, PRESSBED_PORT="9300", TAILPLAN_PORT="9300")
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    assert result.environment["PRESSBED_PORT"] == "9300"
    assert "TAILPLAN_PORT" not in result.environment


@pytest.mark.parametrize("suffix", ["HOST", "PORT", "DATA_DIR", "BASE_URL", "SESSION_SECRET_FILE", "OIDC_CLIENT_SECRET_FILE"])
def test_different_values_under_both_names_fail_and_name_both(tmp_path: Path, token: Path, suffix: str) -> None:
    environ = base(token, **{f"PRESSBED_{suffix}": "one", f"TAILPLAN_{suffix}": "two"})
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode != 0
    assert f"PRESSBED_{suffix}" in result.stderr and f"TAILPLAN_{suffix}" in result.stderr
    assert "different values" in result.stderr
    assert not result.called
    assert not staged_files(result)


def test_other_optional_settings_pass_through_for_the_server_to_resolve(tmp_path: Path, token: Path) -> None:
    """Like the Python entrypoint, only the image defaults and the secret files are resolved here."""
    environ = base(token, PRESSBED_OWNER_LOGIN="one", TAILPLAN_OWNER_LOGIN="two", TAILPLAN_AUTH_MODES="oidc")
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    assert result.environment["PRESSBED_OWNER_LOGIN"] == "one"
    assert result.environment["TAILPLAN_OWNER_LOGIN"] == "two"
    assert result.environment["TAILPLAN_AUTH_MODES"] == "oidc"


def test_a_conflict_between_token_file_names_fails(tmp_path: Path, token: Path) -> None:
    other = secret(tmp_path, "other", "another\n")
    result = run_entrypoint(tmp_path, {"PRESSBED_TOKEN_FILE": str(token), "TAILPLAN_TOKEN_FILE": str(other)}, *COMMAND)
    assert result.returncode != 0 and "TOKEN_FILE" in result.stderr and not result.called


@pytest.mark.parametrize("content", ["", "\n", " \t\n  \n"])
def test_an_empty_or_blank_token_is_refused(tmp_path: Path, content: str) -> None:
    empty = secret(tmp_path, "empty", content)
    result = run_entrypoint(tmp_path, {"PRESSBED_TOKEN_FILE": str(empty)}, *COMMAND)
    assert result.returncode != 0 and "upload token is empty" in result.stderr
    assert not result.called and not (result.runtime / "upload-token").exists()


def test_a_missing_token_file_is_refused(tmp_path: Path) -> None:
    result = run_entrypoint(tmp_path, {"PRESSBED_TOKEN_FILE": str(tmp_path / "absent")}, *COMMAND)
    assert result.returncode != 0 and "upload token cannot be read" in result.stderr
    assert not result.called


def test_a_token_file_that_the_operator_names_must_exist_even_with_a_token_in_the_environment(tmp_path: Path) -> None:
    """A named file fails closed. It never falls back to a bootstrap token."""
    environ = {"PRESSBED_TOKEN_FILE": str(tmp_path / "absent")}
    for as_root in (True, False):
        directory = tmp_path / f"root-{as_root}"
        directory.mkdir()
        result = run_entrypoint(directory, environ, *COMMAND, as_root=as_root)
        assert result.returncode != 0 and "upload token cannot be read" in result.stderr
        assert not result.started


@pytest.mark.parametrize("as_root", [True, False])
def test_with_no_token_source_nothing_is_exported_and_the_server_bootstraps(tmp_path: Path, as_root: bool) -> None:
    result = run_entrypoint(tmp_path, {}, *COMMAND, as_root=as_root)
    assert result.returncode == 0, result.stderr
    seen = result.environment
    assert not [name for name in seen if name.endswith("TOKEN_FILE") or name.endswith("_TOKEN")]
    assert not staged_files(result)


@pytest.mark.parametrize("name", ["PRESSBED_TOKEN", "TAILPLAN_TOKEN"])
@pytest.mark.parametrize("as_root", [True, False])
def test_a_token_in_the_environment_is_left_for_the_server(tmp_path: Path, name: str, as_root: bool) -> None:
    """The default secret file is ignored when a token is set, and the token is not copied anywhere."""
    default = secret(tmp_path, "default-token", "file-token\n")
    result = run_entrypoint(tmp_path, {name: "env-token"}, *COMMAND, as_root=as_root, default_token=default)
    assert result.returncode == 0, result.stderr
    seen = result.environment
    assert seen[name] == "env-token"
    assert "PRESSBED_TOKEN_FILE" not in seen
    assert not staged_files(result)


def test_a_token_in_the_environment_does_not_bypass_a_named_token_file(tmp_path: Path) -> None:
    """Both set is the server's usage error. The script still checks the file it is given."""
    environ = {"PRESSBED_TOKEN": "env-token", "PRESSBED_TOKEN_FILE": str(tmp_path / "absent")}
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode != 0 and "upload token cannot be read" in result.stderr


@pytest.mark.parametrize("as_root", [True, False])
def test_a_blank_token_in_the_environment_is_no_token(tmp_path: Path, as_root: bool) -> None:
    """Compose passes "" for an unset variable. The default secret file still applies then."""
    default = secret(tmp_path, "default-token", "file-token\n")
    environ = {"PRESSBED_TOKEN": "  ", "TAILPLAN_TOKEN": ""}
    result = run_entrypoint(tmp_path, environ, *COMMAND, as_root=as_root, default_token=default)
    assert result.returncode == 0, result.stderr
    expected = str(result.runtime / "upload-token") if as_root else str(default)
    assert result.environment["PRESSBED_TOKEN_FILE"] == expected


def test_the_default_secret_file_is_staged_when_it_exists(tmp_path: Path) -> None:
    default = secret(tmp_path, "default-token", "file-token\n")
    result = run_entrypoint(tmp_path, {}, *COMMAND, default_token=default)
    assert result.returncode == 0, result.stderr
    staged(result.runtime / "upload-token", result.uid, result.gid)
    assert (result.runtime / "upload-token").read_bytes() == default.read_bytes()
    assert result.environment["PRESSBED_TOKEN_FILE"] == str(result.runtime / "upload-token")


def test_the_default_secret_file_must_hold_more_than_whitespace(tmp_path: Path) -> None:
    default = secret(tmp_path, "default-token", " \n")
    result = run_entrypoint(tmp_path, {}, *COMMAND, default_token=default)
    assert result.returncode != 0 and "upload token is empty" in result.stderr
    assert not result.started


def test_a_named_token_file_beats_the_default_secret_file(tmp_path: Path, token: Path) -> None:
    default = secret(tmp_path, "default-token", "file-token\n")
    result = run_entrypoint(tmp_path, base(token), *COMMAND, default_token=default)
    assert result.returncode == 0, result.stderr
    assert (result.runtime / "upload-token").read_bytes() == token.read_bytes()


def test_as_a_non_root_user_the_command_starts_directly(tmp_path: Path, token: Path) -> None:
    """No staging, no setpriv, no runtime folder. The named secret file is used where it is."""
    session = secret(tmp_path, "session-source", "session-value\n")
    environ = base(token, TAILPLAN_SESSION_SECRET_FILE=str(session))
    result = run_entrypoint(tmp_path, environ, *COMMAND, as_root=False)
    assert result.returncode == 0, result.stderr
    assert not result.called and result.ran
    assert result.command_args == ["--flag", "two words"]
    assert not staged_files(result)
    seen = result.environment
    assert seen["PRESSBED_TOKEN_FILE"] == str(token)
    # Only the legacy name moves. The path stays: nothing was copied.
    assert "PRESSBED_SESSION_SECRET_FILE" not in seen and seen["TAILPLAN_SESSION_SECRET_FILE"] == str(session)
    assert seen["PRESSBED_HOST"] == "0.0.0.0" and seen["HOME"] == "/var/lib/tailplan"


def test_as_a_non_root_user_a_legacy_token_file_name_moves_to_the_new_name(tmp_path: Path, token: Path) -> None:
    result = run_entrypoint(tmp_path, {"TAILPLAN_TOKEN_FILE": str(token)}, *COMMAND, as_root=False)
    assert result.returncode == 0, result.stderr
    assert result.environment["PRESSBED_TOKEN_FILE"] == str(token)
    assert "TAILPLAN_TOKEN_FILE" not in result.environment


def test_as_a_non_root_user_a_command_is_still_required_and_conflicts_still_fail(tmp_path: Path, token: Path) -> None:
    first = tmp_path / "first"
    first.mkdir()
    assert run_entrypoint(first, base(token), as_root=False).returncode == 1
    second = tmp_path / "second"
    second.mkdir()
    result = run_entrypoint(second, base(token, PRESSBED_PORT="1", TAILPLAN_PORT="2"), *COMMAND, as_root=False)
    assert result.returncode != 0 and "different values" in result.stderr and not result.started


@pytest.mark.parametrize("name,label", [
    ("SESSION_SECRET_FILE", "session secret"), ("OIDC_CLIENT_SECRET_FILE", "OIDC client secret"),
])
@pytest.mark.parametrize("prefix", ["PRESSBED_", "TAILPLAN_"])
def test_an_optional_secret_file_must_exist_and_hold_more_than_whitespace(
        tmp_path: Path, token: Path, name: str, label: str, prefix: str) -> None:
    blank = secret(tmp_path, "blank", "  \n")
    first = tmp_path / "first"
    first.mkdir()
    result = run_entrypoint(first, base(token, **{prefix + name: str(blank)}), *COMMAND)
    assert result.returncode != 0 and f"{label} is empty" in result.stderr
    assert not result.called
    second = tmp_path / "second"
    second.mkdir()
    result = run_entrypoint(second, base(token, **{prefix + name: str(tmp_path / "absent")}), *COMMAND)
    assert result.returncode != 0 and f"{label} cannot be read" in result.stderr
    assert not result.called


def staged(path: Path, uid: int, gid: int) -> None:
    info = path.lstat()
    assert stat.S_ISREG(info.st_mode)
    assert stat.S_IMODE(info.st_mode) == 0o400
    assert (info.st_uid, info.st_gid) == (uid, gid)


def test_secrets_are_staged_as_0400_runtime_files_and_paths_point_at_them(tmp_path: Path, token: Path) -> None:
    session = secret(tmp_path, "session-source", "session-value\n")
    oidc = secret(tmp_path, "oidc-source", "oidc-value\n")
    environ = base(token, TAILPLAN_SESSION_SECRET_FILE=str(session), PRESSBED_OIDC_CLIENT_SECRET_FILE=str(oidc))
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    runtime = result.runtime
    assert stat.S_IMODE(runtime.stat().st_mode) == 0o700
    assert (runtime.stat().st_uid, runtime.stat().st_gid) == (result.uid, result.gid)
    for name, source in (("upload-token", token), ("session-secret", session), ("oidc-client-secret", oidc)):
        staged(runtime / name, result.uid, result.gid)
        assert (runtime / name).read_bytes() == source.read_bytes()
    seen = result.environment
    assert seen["PRESSBED_TOKEN_FILE"] == str(runtime / "upload-token")
    assert seen["PRESSBED_SESSION_SECRET_FILE"] == str(runtime / "session-secret")
    assert seen["PRESSBED_OIDC_CLIENT_SECRET_FILE"] == str(runtime / "oidc-client-secret")
    for legacy in ("TAILPLAN_TOKEN_FILE", "TAILPLAN_SESSION_SECRET_FILE", "TAILPLAN_OIDC_CLIENT_SECRET_FILE"):
        assert legacy not in seen


def test_only_the_token_is_staged_when_no_other_secret_is_set(tmp_path: Path, token: Path) -> None:
    result = run_entrypoint(tmp_path, {"TAILPLAN_TOKEN_FILE": str(token)}, *COMMAND)
    assert result.returncode == 0, result.stderr
    assert sorted(path.name for path in result.runtime.iterdir()) == ["upload-token"]
    seen = result.environment
    assert seen["PRESSBED_TOKEN_FILE"] == str(result.runtime / "upload-token")
    assert "TAILPLAN_TOKEN_FILE" not in seen
    assert "PRESSBED_SESSION_SECRET_FILE" not in seen and "PRESSBED_OIDC_CLIENT_SECRET_FILE" not in seen


def test_staging_replaces_links_planted_before_the_run(tmp_path: Path, token: Path) -> None:
    """A leftover link in the runtime folder is replaced. The file it points at stays untouched."""
    victim = tmp_path / "victim"
    victim.write_text("keep me\n")
    victim.chmod(0o644)
    oidc = secret(tmp_path, "oidc-source", "oidc-value\n")
    plant = {"upload-token": victim, "oidc-client-secret": tmp_path / "nowhere"}

    def plant_links(runtime: Path) -> None:
        runtime.mkdir(mode=0o700)
        for name, target in plant.items():
            (runtime / name).symlink_to(target)

    result = run_entrypoint(tmp_path, base(token, PRESSBED_OIDC_CLIENT_SECRET_FILE=str(oidc)), *COMMAND,
                            before=plant_links)
    assert result.returncode == 0, result.stderr
    assert victim.read_text() == "keep me\n"
    assert stat.S_IMODE(victim.stat().st_mode) == 0o644
    assert not (tmp_path / "nowhere").exists()
    for name, source in (("upload-token", token), ("oidc-client-secret", oidc)):
        staged(result.runtime / name, result.uid, result.gid)
        assert (result.runtime / name).read_bytes() == source.read_bytes()


def test_privileges_drop_through_setpriv_before_the_command(tmp_path: Path, token: Path) -> None:
    result = run_entrypoint(tmp_path, base(token), *COMMAND)
    assert result.returncode == 0, result.stderr
    assert result.setpriv_args == [
        f"--reuid={result.uid}", f"--regid={result.gid}", "--clear-groups", "--",
        "pressbed-server", "--flag", "two words",
    ]


def test_the_environment_cannot_change_the_runtime_user_or_folder(tmp_path: Path, token: Path) -> None:
    hostile = base(token, RUNTIME_UID="0", RUNTIME_GID="0", RUNTIME_DIRECTORY="/etc",
                   STAGING_OWNER="1:1", PRESSBED_RUNTIME_UID="0", TAILPLAN_RUNTIME_DIRECTORY="/etc")
    result = run_entrypoint(tmp_path, hostile, *COMMAND)
    assert result.returncode == 0, result.stderr
    assert result.setpriv_args[:3] == [f"--reuid={result.uid}", f"--regid={result.gid}", "--clear-groups"]
    assert (result.runtime / "upload-token").exists()
    assert not Path("/etc/upload-token").exists()


def test_values_with_spaces_and_quotes_survive(tmp_path: Path, token: Path) -> None:
    owner = "o'wner \"x\" $HOME `id`"
    result = run_entrypoint(tmp_path, base(token, PRESSBED_OWNER_LOGIN=owner,
                                           PRESSBED_DATA_DIR=str(tmp_path / "data dir")), *COMMAND)
    assert result.returncode == 0, result.stderr
    assert result.environment["PRESSBED_OWNER_LOGIN"] == owner
    assert result.environment["HOME"] == str(tmp_path / "data dir")


PUBLIC_SUFFIXES = (
    "PUBLIC_HOST_S", "PUBLIC_HOST_SHARE", "PUBLIC_CF_ACCOUNT_ID", "PUBLIC_CF_PROJECT",
    "PUBLIC_CF_TOKEN_FILE", "PUBLIC_SIGNING_KEY_FILE", "PUBLIC_SIGNING_KID",
    "PUBLIC_PUBLIC_KEYS_FILE", "PUBLIC_SCANNER_RULES_FILE", "PUBLIC_STATE_DIR", "PUBLIC_API_BASE",
)


def test_every_internet_link_setting_is_optional_and_passes_through(tmp_path: Path, token: Path) -> None:
    unset = run_entrypoint(tmp_path, base(token), *COMMAND)
    assert unset.returncode == 0, unset.stderr
    assert not [name for name in unset.environment if "PUBLIC_" in name]
    other = tmp_path / "other"
    other.mkdir()
    values = {f"PRESSBED_{suffix}": f"value-{suffix}" for suffix in PUBLIC_SUFFIXES
              if not suffix.endswith(("TOKEN_FILE", "SIGNING_KEY_FILE"))}
    values["PRESSBED_PUBLIC_HOST"] = "share.example.test"
    values["PRESSBED_PUBLIC_SWEEP_INTERVAL"] = "1h"
    result = run_entrypoint(other, base(token, **values), *COMMAND)
    assert result.returncode == 0, result.stderr
    for name, value in values.items():
        assert result.environment[name] == value


def test_internet_link_secrets_are_staged_as_0400_runtime_files(tmp_path: Path, token: Path) -> None:
    cf_token = secret(tmp_path, "cf-token-source", "cf-token-value\n", 0o600)
    signing = secret(tmp_path, "signing-source", "-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----\n", 0o600)
    environ = base(
        token,
        PRESSBED_PUBLIC_HOST_S="s.example.test",
        PRESSBED_PUBLIC_HOST_SHARE="share.example.test",
        PRESSBED_PUBLIC_CF_ACCOUNT_ID="acct",
        PRESSBED_PUBLIC_CF_PROJECT="proj",
        PRESSBED_PUBLIC_CF_TOKEN_FILE=str(cf_token),
        TAILPLAN_PUBLIC_SIGNING_KEY_FILE=str(signing),
    )
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    runtime = result.runtime
    assert sorted(path.name for path in runtime.iterdir()) == [
        "public-cf-token", "public-signing-key", "upload-token",
    ]
    for name, source in (("public-cf-token", cf_token), ("public-signing-key", signing)):
        staged(runtime / name, result.uid, result.gid)
        assert (runtime / name).read_bytes() == source.read_bytes()
    seen = result.environment
    assert seen["PRESSBED_PUBLIC_CF_TOKEN_FILE"] == str(runtime / "public-cf-token")
    assert seen["PRESSBED_PUBLIC_SIGNING_KEY_FILE"] == str(runtime / "public-signing-key")
    assert "TAILPLAN_PUBLIC_SIGNING_KEY_FILE" not in seen
    assert seen["PRESSBED_PUBLIC_HOST_S"] == "s.example.test"
    # No secret value reaches the environment.
    assert not [value for value in seen.values() if "cf-token-value" in value]


def test_a_missing_internet_link_secret_is_left_for_the_server(tmp_path: Path, token: Path) -> None:
    """The entrypoint never fails on these settings. The server refuses a bad set at start."""
    absent = str(tmp_path / "absent")
    environ = base(token, PRESSBED_PUBLIC_CF_TOKEN_FILE=absent, PRESSBED_PUBLIC_SIGNING_KEY_FILE=absent)
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode == 0, result.stderr
    assert sorted(path.name for path in result.runtime.iterdir()) == ["upload-token"]
    assert result.environment["PRESSBED_PUBLIC_CF_TOKEN_FILE"] == absent


@pytest.mark.parametrize("suffix", ["PUBLIC_CF_TOKEN_FILE", "PUBLIC_SIGNING_KEY_FILE"])
def test_different_internet_link_secret_names_fail(tmp_path: Path, token: Path, suffix: str) -> None:
    environ = base(token, **{f"PRESSBED_{suffix}": "one", f"TAILPLAN_{suffix}": "two"})
    result = run_entrypoint(tmp_path, environ, *COMMAND)
    assert result.returncode != 0 and "different values" in result.stderr
    assert not result.called
