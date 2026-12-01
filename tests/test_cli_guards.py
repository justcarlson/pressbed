"""Server-free tests for the CLI draft bindings, publish guard, offline check and public mirror."""
from __future__ import annotations

import importlib.machinery
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def _load_script(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


share = _load_script("tailplan_share_bindings", ROOT / "bin" / "tailplan-share")
guard = _load_script("tailplan_publish_guard_bindings", ROOT / "bin" / "tailplan-publish-guard")


class BindingAndGuardTests(unittest.TestCase):
    def test_per_draft_bindings_isolate_apis_and_move_corrupt_files_aside(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            state_dir = root / ".tailplan"
            source = root / "plan.html"
            source.write_text("<title>Plan</title>", encoding="utf-8")

            # Legacy drafts.json works as read-only fallback and stays untouched on save.
            legacy_path = state_dir / "drafts.json"
            legacy_path.parent.mkdir(parents=True)
            legacy_content = json.dumps({"files": {str(source.resolve()): {"draftId": "legacy123"}}})
            legacy_path.write_text(legacy_content, encoding="utf-8")
            self.assertEqual(
                "legacy123",
                share.find_draft_binding(state_dir, "https://one.example.test", source)["draftId"],
            )

            p1 = share.save_draft_binding(
                state_dir,
                "https://one.example.test",
                source,
                {"draftId": "draftone1", "publicUrl": "https://one.example.test/d/draftone1", "versionNumber": 1},
            )
            self.assertEqual(legacy_content, legacy_path.read_text(encoding="utf-8"))
            p2 = share.save_draft_binding(
                state_dir,
                "https://two.example.test",
                source,
                {"draftId": "drafttwo2", "publicUrl": "https://two.example.test/d/drafttwo2", "versionNumber": 3},
            )
            self.assertNotEqual(p1, p2)
            self.assertEqual(
                "draftone1",
                share.find_draft_binding(state_dir, "https://one.example.test", source)["draftId"],
            )
            self.assertEqual(
                "drafttwo2",
                share.find_draft_binding(state_dir, "https://two.example.test", source)["draftId"],
            )

            # Corrupt binding file is moved aside instead of silently lost.
            p1.write_text("{corrupt", encoding="utf-8")
            stderr = io.StringIO()
            fallback = share.find_draft_binding(state_dir, "https://one.example.test", source, stderr=stderr)
            self.assertEqual("legacy123", fallback["draftId"])
            self.assertFalse(p1.exists())
            moved = list(p1.parent.glob(f"{p1.name}.corrupt-*"))
            self.assertEqual(1, len(moved))
            self.assertEqual("{corrupt", moved[0].read_text(encoding="utf-8"))
            self.assertIn("Moved it to", stderr.getvalue())

            # SL1-10: valid JSON with invalid schema in per-draft binding is also moved aside.
            p2.write_text(json.dumps({"draftId": "bad!"}), encoding="utf-8")
            stderr2 = io.StringIO()
            self.assertEqual(
                "legacy123",
                share.find_draft_binding(state_dir, "https://two.example.test", source, stderr=stderr2)["draftId"],
            )
            self.assertFalse(p2.exists())
            self.assertIn("invalid state", stderr2.getvalue())

    def test_download_safety_blocks_traversal_and_broken_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cwd = root / "cwd"
            cwd.mkdir()
            state_dir = root / "state"

            # Malicious draftId, slug, and versionNumber are rejected.
            for bad in (
                {"draftId": "../../evil", "slug": None, "versionNumber": 1, "owned": False, "pages": [{"path": "index.html", "html": "<title>X</title>"}]},
                {"draftId": "valid123", "slug": "../../evil", "versionNumber": 1, "owned": False, "pages": [{"path": "index.html", "html": "<title>X</title>"}]},
                {"draftId": "valid123", "slug": "good-slug", "versionNumber": "/../../x", "owned": False, "pages": [{"path": "index.html", "html": "<title>X</title>"}]},
            ):
                with self.assertRaises(share.ConfigurationFailure):
                    share.write_downloaded_source(bad, base_url="https://tailplan.test", state_dir=state_dir, cwd=cwd)

            # Broken symlink at default target is skipped cleanly without following it.
            broken = cwd / "safe-slug-v1.html"
            outside = root / "outside.txt"
            broken.symlink_to(outside)
            receipt = share.write_downloaded_source(
                {
                    "draftId": "valid123",
                    "slug": "safe-slug",
                    "title": "Safe",
                    "versionNumber": 1,
                    "owned": False,
                    "pages": [{"path": "index.html", "html": "<title>Safe</title>"}],
                },
                base_url="https://tailplan.test",
                state_dir=state_dir,
                cwd=cwd,
            )
            self.assertFalse(outside.exists())
            self.assertTrue(receipt["path"].endswith("safe-slug-v1-2.html"))
            self.assertIn("--new", receipt["uploadCommand"])
            self.assertIsNone(share.find_draft_binding(state_dir, "https://tailplan.test", Path(receipt["path"])))

    def test_remote_offline_check_and_url_normalization(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            html_file = root / "plan.html"
            html_file.write_text(
                '<meta name="viewport" content="width=device-width, initial-scale=1"><title>P</title>',
                encoding="utf-8",
            )
            fake_ssh = root / "bin" / "ssh"
            fake_ssh.parent.mkdir()
            fake_ssh.write_text("#!/bin/sh\nexit 255\n", encoding="utf-8")
            fake_ssh.chmod(0o755)
            env = {**os.environ, "PATH": str(fake_ssh.parent) + os.pathsep + os.environ["PATH"]}
            completed = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), "check", str(html_file), "--slug", "bad_slug", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(1, completed.returncode)
            bad_report = json.loads(completed.stdout)
            self.assertFalse(bad_report["ok"])
            self.assertEqual("unavailable", bad_report["slug"]["status"])

            # N1-5 / N2-4 / SL3-4: parse_draft_ref validates host/port and allows subpath URLs without base_url.
            with self.assertRaises(share.ConfigurationFailure):
                share.parse_draft_ref("https://other.example/d/my-plan", "https://tailplan.test")
            with self.assertRaises(share.ConfigurationFailure):
                share.parse_draft_ref("https://tailplan.test:bad/d/my-plan", "https://tailplan.test")
            with self.assertRaises(share.ConfigurationFailure):
                share.parse_draft_ref("https://tailplan.test:bad/d/my-plan")
            self.assertEqual(
                "my-plan",
                share.parse_draft_ref("https://tailplan.test/d/my-plan/share", "https://tailplan.test"),
            )
            self.assertEqual(
                "my-plan",
                share.parse_draft_ref("https://tailplan.test/tailplan/d/my-plan/share"),
            )

            completed = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), "check", str(html_file), "--slug", "good-slug", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(1, completed.returncode)
            report = json.loads(completed.stdout)
            self.assertFalse(report["ok"])
            self.assertTrue(report["offline"])
            self.assertTrue(report["markupOk"])
            self.assertEqual("unchecked", report["slug"]["status"])

            # SL1-8 / N2-4: subpath URL ref is normalized before SSH management commands.
            echo_ssh = root / "bin2" / "ssh"
            echo_ssh.parent.mkdir()
            echo_ssh.write_text('#!/usr/bin/env python3\nimport json,sys\nprint(json.dumps(sys.argv[1:]))\n', encoding="utf-8")
            echo_ssh.chmod(0o755)
            env2 = {**os.environ, "PATH": str(echo_ssh.parent) + os.pathsep + os.environ["PATH"]}
            fav_run = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), "favorite", "https://tailplan.test/tailplan/d/My-Plan"],
                env=env2,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(["tailplan-server", "tailplan-share", "favorite", "my-plan"], json.loads(fav_run.stdout))

            # C2-4: online remote check rewrites the staged remote path to the local source path.
            online_bin = root / "bin3"
            online_bin.mkdir()
            (online_bin / "scp").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            (online_bin / "scp").chmod(0o755)
            (online_bin / "ssh").write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "args = sys.argv[2:]\n"
                "if args[:2] == ['mktemp', '-d']:\n"
                "    print('/tmp/tailplan-upload.Ab12Cd34')\n"
                "elif args[:2] == ['tailplan-share', 'check']:\n"
                "    print(json.dumps({'ok': True, 'path': args[2], 'pages': [], 'issues': [], 'errors': [], 'warnings': []}))\n",
                encoding="utf-8",
            )
            (online_bin / "ssh").chmod(0o755)
            env3 = {**os.environ, "PATH": str(online_bin) + os.pathsep + os.environ["PATH"]}
            online_chk = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), "check", str(html_file), "--json"],
                env=env3,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(str(html_file.resolve()), json.loads(online_chk.stdout)["path"])

            # C3-3 / F3-3: remote check error envelope forwards error text instead of "Not ready.".
            err_bin = root / "bin3_err"
            err_bin.mkdir()
            (err_bin / "scp").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            (err_bin / "scp").chmod(0o755)
            (err_bin / "ssh").write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "args = sys.argv[2:]\n"
                "if args[:2] == ['mktemp', '-d']:\n"
                "    print('/tmp/tailplan-upload.Ef56Gh78')\n"
                "elif args[:2] == ['tailplan-share', 'check']:\n"
                "    print(json.dumps({'ok': False, 'category': 'authentication', 'error': 'Token rejected.'}))\n"
                "    sys.exit(1)\n",
                encoding="utf-8",
            )
            (err_bin / "ssh").chmod(0o755)
            env3_err = {**os.environ, "PATH": str(err_bin) + os.pathsep + os.environ["PATH"]}
            err_txt = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), "check", str(html_file)],
                env=env3_err,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(1, err_txt.returncode)
            self.assertIn("Token rejected.", err_txt.stderr)
            self.assertNotIn("Not ready.", err_txt.stdout)
            err_json = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), "check", str(html_file), "--json"],
                env=env3_err,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(1, err_json.returncode)
            err_payload = json.loads(err_json.stdout)
            self.assertEqual("Token rejected.", err_payload["error"])
            self.assertNotIn("path", err_payload)

            # F2-2: remote CLI retries slug-only on slug_names_other_draft conflict code.
            retry_bin = root / "bin4"
            retry_bin.mkdir()
            (retry_bin / "scp").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            (retry_bin / "scp").chmod(0o755)
            calls_log = root / "ssh-calls.jsonl"
            (retry_bin / "ssh").write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                f"log = {str(calls_log)!r}\n"
                "args = sys.argv[2:]\n"
                "if args[:2] == ['mktemp', '-d']:\n"
                "    print('/tmp/tailplan-upload.Cd34Ef56')\n"
                "elif args and args[0] == 'tailplan-share':\n"
                "    with open(log, 'a', encoding='utf-8') as f:\n"
                "        f.write(json.dumps(args) + '\\n')\n"
                "    if '--draft' in args:\n"
                "        print(json.dumps({'ok': False, 'category': 'conflict', 'code': 'slug_names_other_draft', 'error': 'different wording'}))\n"
                "        sys.exit(1)\n"
                "    print(json.dumps({'ok': True, 'draftId': 'target123456', 'slug': 'target-slug', 'publicUrl': 'https://tailplan.test/d/target-slug', 'versionNumber': 2, 'warnings': []}))\n",
                encoding="utf-8",
            )
            (retry_bin / "ssh").chmod(0o755)
            fake_home = root / "home"
            fake_home.mkdir()
            share.save_draft_binding(
                fake_home / ".tailplan",
                "ssh://tailplan-server",
                html_file,
                {
                    "draftId": "olddraft1234",
                    "publicUrl": "https://tailplan.test/d/olddraft1234",
                    "versionNumber": 1,
                },
            )
            env4 = {**os.environ, "HOME": str(fake_home), "PATH": str(retry_bin) + os.pathsep + os.environ["PATH"]}
            remote_retry = subprocess.run(
                [sys.executable, str(ROOT / "bin" / "tailplan-share-remote"), str(html_file), "--slug", "target-slug", "--json"],
                env=env4,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual("target123456", json.loads(remote_retry.stdout)["draftId"])
            logged = [json.loads(line) for line in calls_log.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(2, len(logged))
            self.assertIn("--draft", logged[0])
            self.assertNotIn("--draft", logged[1])

    def test_publish_guard_allows_new_safe_commands_and_rejects_abuse(self) -> None:
        for args in (
            ["favorite", "my-plan"],
            ["unfavorite", "my-plan"],
            ["download", "my-plan", "--print-source"],
            ["check", "--slug", "my-plan", "--json"],
        ):
            with (
                patch.object(guard, "configured_share_command", return_value="/publisher"),
                patch.object(guard.os, "execv", side_effect=SystemExit(0)) as execute,
                self.assertRaises(SystemExit) as exited,
            ):
                guard.execute(["tailplan-share", *args])
            self.assertEqual(0, exited.exception.code, args)
            execute.assert_called_once_with("/publisher", ["/publisher", *args])

        # Staged --files-json, --slug, and symlinked parent directory checks using isolated tmp dirs (F1-15).
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            staged = root / "tailplan-upload.Zz12Yy34"
            staged.mkdir(mode=0o700)
            pages_json = staged / "pages.json"
            pages_json.write_text('{"files":[{"path":"index.html","html":"<title>X</title>"}]}', encoding="utf-8")
            esc_root = re.escape(str(root))
            patched_file_re = re.compile(rf"({esc_root}/tailplan-upload\.[A-Za-z0-9]{{8}})/([A-Za-z0-9_][A-Za-z0-9_.-]{{0,254}})")
            with (
                patch.object(guard, "FILE_RE", patched_file_re),
                patch.object(guard, "configured_share_command", return_value="/publisher"),
                patch.object(guard.os, "execv", side_effect=SystemExit(0)) as execute,
                self.assertRaises(SystemExit) as exited,
            ):
                guard.execute(["tailplan-share", "--files-json", str(pages_json), "--slug", "my-site", "--json"])
            self.assertEqual(0, exited.exception.code)
            execute.assert_called_once()

            with (
                patch.object(guard, "FILE_RE", patched_file_re),
                self.assertRaises(SystemExit) as exited,
            ):
                guard.execute(["tailplan-share", "--files-json", str(pages_json), "--slug", "my-site", "--new"])
            self.assertEqual(126, exited.exception.code)

            # SL1-2: symlinked staging directory is denied.
            real_dir = root / "real"
            real_dir.mkdir()
            (real_dir / "secret.html").write_text("<title>S</title>", encoding="utf-8")
            link_dir = root / "tailplan-upload.Sym12345"
            link_dir.symlink_to(real_dir)
            with patch.object(guard, "FILE_RE", patched_file_re):
                for cmd in (
                    ["tailplan-share", f"{link_dir}/secret.html"],
                    ["tailplan-share", "check", f"{link_dir}/secret.html"],
                ):
                    with self.assertRaises(SystemExit) as exited:
                        guard.execute(cmd)
                    self.assertEqual(126, exited.exception.code, cmd)

        for bad in (
            ["download", "my-plan"],
            ["download", "../secret", "--print-source"],
            ["favorite", "-bad"],
            ["check", "/etc/passwd"],
            ["check", "--slug", "BAD"],
        ):
            with self.assertRaises(SystemExit) as exited:
                guard.execute(["tailplan-share", *bad])
            self.assertEqual(126, exited.exception.code, bad)

    def test_share_public_resolves_slug_urls_and_multipage(self) -> None:
        public_mod = _load_script("tailplan_share_public_006", ROOT / "bin" / "tailplan-share-public")
        self.assertEqual(
            "secret-plan-v2",
            public_mod.draft_ref_from_value("https://host.test/tailplan/d/secret-plan-v2/share"),
        )
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            meta_file = root / "metadata.json"
            draft_dir = root / "drafts" / "abc123456789"
            v1_html = draft_dir / "v1.html"
            sub_html = draft_dir / "v1" / "sub" / "page.html"
            sub_html.parent.mkdir(parents=True)
            v1_html.write_text("<title>..</title><p>Home</p>", encoding="utf-8")
            sub_html.write_text("<title>Sub</title><p>Subpage</p>", encoding="utf-8")
            meta_file.write_text(
                json.dumps(
                    {
                        "drafts": {
                            "abc123456789": {
                                "draftId": "abc123456789",
                                "slug": "secret-plan-v2",
                                "title": "..",
                                "currentObject": str(v1_html),
                                "latestVersionNumber": 1,
                                "versions": {
                                    "1": {
                                        "pageCount": 2,
                                        "pages": [
                                            {"path": "index.html"},
                                            {"path": "sub/page.html"},
                                        ],
                                    }
                                },
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(public_mod, "TAILPLAN_META", meta_file):
                loaded = public_mod.load_draft("secret-plan-v2")
            self.assertEqual("abc123456789", loaded["draftId"])

            # C1-4 / C2-3: multi-page folder export handles dot-only titles and copies subpages.
            captured: dict[str, object] = {}

            def fake_run(cmd: list[str], **_kwargs):
                target_dir = Path(cmd[2])
                captured["name"] = target_dir.name
                captured["files"] = sorted(
                    p.relative_to(target_dir).as_posix()
                    for p in target_dir.rglob("*.html")
                )
                return subprocess.CompletedProcess(cmd, 0, stdout="https://postplan.test/p/ok\n", stderr="")

            with (
                patch.object(public_mod, "TAILPLAN_META", meta_file),
                patch.object(public_mod.shutil, "which", return_value="/usr/bin/postplan"),
                patch.object(public_mod.subprocess, "run", side_effect=fake_run),
                patch.object(
                    public_mod.sys,
                    "argv",
                    ["tailplan-share-public", "https://host.test/tailplan/d/secret-plan-v2", "--i-approve-public-sharing"],
                ),
            ):
                rc = public_mod.main()
            self.assertEqual(0, rc)
            self.assertEqual("abc123456789", captured["name"])
            self.assertEqual(["index.html", "sub/page.html"], captured["files"])
