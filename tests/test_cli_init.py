"""Tests for tailplan init: the self-host scaffold."""
import json
import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

import tailplan_cli as cli

ROOT = Path(__file__).resolve().parents[1]
POSIX = os.name == "posix"


def init(tmp_path, *args, name="stack"):
    target = tmp_path / name
    code = cli.main(["init", str(target), *args])
    return code, target


def mode(path):
    return stat.S_IMODE(path.stat().st_mode)


def test_init_writes_expected_files(tmp_path, capsys):
    code, target = init(tmp_path, "--hostname", "plans", "--owner", "ada@example.test")
    out = capsys.readouterr().out
    assert code == 0
    names = {p.relative_to(target).as_posix() for p in target.rglob("*")}
    assert names == {"compose.yaml", "serve.json", ".env", ".gitignore", "secrets",
                     "secrets/upload_token", "secrets/session_secret"}
    assert not [n for n in names if n.endswith(".sh")]
    assert (target / ".gitignore").read_text().split() == ["secrets/", ".env"]
    env = dict(line.split("=", 1) for line in (target / ".env").read_text().splitlines())
    assert env == {"TS_HOSTNAME": "plans", "TAILPLAN_BASE_URL": "auto",
                   "TAILPLAN_OWNER_LOGIN": "ada@example.test", "TS_AUTHKEY": ""}
    assert f"docker compose -f {target}/compose.yaml up -d" in out
    assert "npx -y github:justcarlson/taildoc connect https://plans." in out


@pytest.mark.skipif(not POSIX, reason="POSIX modes")
def test_init_modes_and_secrets(tmp_path):
    code, target = init(tmp_path)
    assert code == 0
    assert mode(target) == 0o700 and mode(target / "secrets") == 0o700
    assert mode(target / ".env") == 0o600
    values = []
    for name in ("upload_token", "session_secret"):
        path = target / "secrets" / name
        assert mode(path) == 0o600
        values.append(path.read_text().strip())
    assert values[0] != values[1]
    for value in values:
        assert len(value) >= 43  # 32 bytes in urlsafe base64


def test_init_compose_is_hardened(tmp_path):
    code, target = init(tmp_path)
    assert code == 0
    compose = yaml.safe_load((target / "compose.yaml").read_text())
    sidecar, app = compose["services"]["ts-tailplan"], compose["services"]["tailplan"]
    assert sidecar["image"].startswith("tailscale/tailscale")
    assert "/dev/net/tun:/dev/net/tun" in sidecar["devices"]
    assert app["image"] == "ghcr.io/justcarlson/tailplan:latest"
    assert app["network_mode"] == "service:ts-tailplan"
    assert app["read_only"] is True and app["cap_drop"] == ["ALL"]
    assert "no-new-privileges:true" in app["security_opt"]
    assert not any("ports" in service for service in compose["services"].values())
    environment = app["environment"]
    assert environment["TAILPLAN_AUTH_MODES"] == "tailscale,api_key"
    assert environment["TAILPLAN_TRUST_TAILSCALE_IDENTITY"] == "1"
    assert environment["TAILPLAN_TAILSCALE_VIEWER"] == "1"
    assert environment["TAILPLAN_BASE_URL"] == "${TAILPLAN_BASE_URL:-auto}"
    assert "TAILPLAN_OWNER_LOGIN" in environment
    serve = json.loads((target / "serve.json").read_text())
    handler = serve["Web"]["${TS_CERT_DOMAIN}:443"]["Handlers"]["/"]
    assert handler["Proxy"] == "http://127.0.0.1:9128" and serve["TCP"]["443"]["HTTPS"] is True


def test_init_custom_image_and_base_url(tmp_path):
    code, target = init(tmp_path, "--image", "registry.example.test/tp:1.2", "--base-url",
                        "https://plans.example.ts.net/")
    assert code == 0
    assert yaml.safe_load((target / "compose.yaml").read_text())["services"]["tailplan"]["image"] == \
        "registry.example.test/tp:1.2"
    assert "TAILPLAN_BASE_URL=https://plans.example.ts.net\n" in (target / ".env").read_text()


@pytest.mark.parametrize("flag,value", [
    ("--hostname", "Bad Name"), ("--hostname", "x-"), ("--owner", "a b;rm"),
    ("--image", "bad image"), ("--base-url", "ftp://x.example.test"),
])
def test_init_rejects_bad_values(tmp_path, capsys, flag, value):
    code, target = init(tmp_path, flag, value)
    assert code == 1 and "tailplan init" in capsys.readouterr().err
    assert not (target / "compose.yaml").exists()


def test_init_refuses_overwrite_without_force_and_keeps_secrets(tmp_path, capsys):
    code, target = init(tmp_path)
    assert code == 0
    first = (target / "secrets" / "upload_token").read_text()
    (target / ".env").write_text("TS_HOSTNAME=x\nTS_AUTHKEY=tskey-keep\n")
    code, _ = init(tmp_path)
    assert code == 1 and "--force" in capsys.readouterr().err
    assert "tskey-keep" in (target / ".env").read_text()
    code, _ = init(tmp_path, "--force")
    assert code == 0
    assert (target / "secrets" / "upload_token").read_text() == first
    assert "TS_AUTHKEY=tskey-keep" in (target / ".env").read_text()


@pytest.mark.parametrize("flag,value", [
    ("--hostname", "plans\n"), ("--owner", "ada@example.test\n"), ("--image", "ghcr.io/x/y:1\n"),
])
def test_init_rejects_trailing_newline(tmp_path, capsys, flag, value):
    code, target = init(tmp_path, flag, value)
    assert code == 1 and not (target / ".env").exists()


@pytest.mark.skipif(not POSIX, reason="symlinks and modes")
def test_init_refuses_symlinked_folders_and_ignores_symlinked_env(tmp_path, capsys):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    target = tmp_path / "stack"
    target.mkdir()
    (target / "secrets").symlink_to(elsewhere, target_is_directory=True)
    code, _ = init(tmp_path)
    assert code == 1 and not any(elsewhere.iterdir())
    (target / "secrets").unlink()
    (elsewhere / "leak").write_text("TS_AUTHKEY=tskey-leak\n")
    (target / ".env").symlink_to(elsewhere / "leak")
    code, _ = init(tmp_path, "--force")
    assert code == 0 and "tskey-leak" not in (target / ".env").read_text()
    assert (elsewhere / "leak").read_text() == "TS_AUTHKEY=tskey-leak\n"


@pytest.mark.skipif(not POSIX, reason="POSIX modes")
def test_init_creates_folders_private_under_open_umask(tmp_path):
    old = os.umask(0o022)
    try:
        code, target = init(tmp_path, name="a/b")
    finally:
        os.umask(old)
    assert code == 0 and mode(target / "secrets") == 0o700 and mode(target) == 0o700


def test_init_non_utf8_secret_is_replaced_not_a_crash(tmp_path):
    code, target = init(tmp_path)
    assert code == 0
    (target / "secrets" / "upload_token").write_bytes(b"\xff\xfe")
    code, _ = init(tmp_path, "--force")
    assert code == 0 and (target / "secrets" / "upload_token").read_text().strip()


def test_init_json_output(tmp_path, capsys):
    code, target = init(tmp_path, "--json")
    result = json.loads(capsys.readouterr().out)
    assert code == 0 and result["ok"] is True and result["directory"] == str(target)
    assert not any(value.startswith("tp_") for value in result["nextSteps"])


def test_init_default_directory_is_tailplan(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert cli.main(["init"]) == 0
    assert (tmp_path / "tailplan" / "compose.yaml").is_file()


@pytest.mark.skipif(shutil.which("docker") is None, reason="docker is not installed")
def test_init_compose_validates_with_docker(tmp_path):
    code, target = init(tmp_path)
    assert code == 0
    result = subprocess.run(["docker", "compose", "-f", str(target / "compose.yaml"), "config", "-q"],
                            capture_output=True, text=True, timeout=120)
    if "permission denied" in result.stderr.lower() or "cannot connect" in result.stderr.lower():
        pytest.skip("docker is not usable here")
    assert result.returncode == 0, result.stderr
