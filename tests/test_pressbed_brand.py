"""Cover the Pressbed brand constants and the legacy-compatible helpers."""
from __future__ import annotations

import ast
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

import pressbed_brand as brand

SOURCE = Path(brand.__file__).read_text(encoding="utf-8")


class ResolveEnvTests(unittest.TestCase):
    def setUp(self) -> None:
        brand.reset_env_warnings()
        self.addCleanup(brand.reset_env_warnings)
        self.messages: list[str] = []

    def resolve(self, environ: dict, **kwargs) -> str:
        return brand.resolve_env("PORT", environ=environ, warn=self.messages.append, **kwargs)

    def test_new_name_only(self) -> None:
        self.assertEqual("1", self.resolve({"PRESSBED_PORT": "1"}))
        self.assertEqual([], self.messages)

    def test_legacy_name_only_warns_exactly_once(self) -> None:
        env = {"TAILPLAN_PORT": "2"}
        self.assertEqual("2", self.resolve(env))
        self.assertEqual("2", self.resolve(env))
        self.assertEqual(1, len(self.messages))
        self.assertIn("TAILPLAN_PORT", self.messages[0])
        self.assertIn("PRESSBED_PORT", self.messages[0])

    def test_warning_is_per_suffix(self) -> None:
        brand.resolve_env("A", environ={"TAILPLAN_A": "1"}, warn=self.messages.append)
        brand.resolve_env("B", environ={"TAILPLAN_B": "1"}, warn=self.messages.append)
        self.assertEqual(2, len(self.messages))

    def test_explicit_warned_keys_set_is_used(self) -> None:
        seen: set[str] = set()
        env = {"TAILPLAN_PORT": "2"}
        self.resolve(env, warned_keys=seen)
        self.assertEqual({"PORT"}, seen)
        # The module-level set stays untouched, so a second call with `seen` is quiet.
        self.resolve(env, warned_keys=seen)
        self.assertEqual(1, len(self.messages))
        self.resolve(env)
        self.assertEqual(2, len(self.messages))

    def test_reset_env_warnings_allows_a_new_warning(self) -> None:
        env = {"TAILPLAN_PORT": "2"}
        self.resolve(env)
        brand.reset_env_warnings()
        self.resolve(env)
        self.assertEqual(2, len(self.messages))

    def test_default_warn_writes_to_stderr(self) -> None:
        import contextlib
        import io

        buffer = io.StringIO()
        with contextlib.redirect_stderr(buffer):
            brand.resolve_env("PORT", environ={"TAILPLAN_PORT": "2"})
        self.assertIn("TAILPLAN_PORT", buffer.getvalue())

    def test_both_equal_is_quiet(self) -> None:
        self.assertEqual("3", self.resolve({"PRESSBED_PORT": "3", "TAILPLAN_PORT": "3"}))
        self.assertEqual([], self.messages)

    def test_both_different_raises_and_names_both_keys(self) -> None:
        with self.assertRaises(ValueError) as caught:
            self.resolve({"PRESSBED_PORT": "1", "TAILPLAN_PORT": "2"})
        self.assertIn("PRESSBED_PORT", str(caught.exception))
        self.assertIn("TAILPLAN_PORT", str(caught.exception))

    def test_empty_new_falls_back_to_legacy(self) -> None:
        self.assertEqual("2", self.resolve({"PRESSBED_PORT": "", "TAILPLAN_PORT": "2"}))
        self.assertEqual(1, len(self.messages))

    def test_empty_legacy_never_conflicts(self) -> None:
        self.assertEqual("1", self.resolve({"PRESSBED_PORT": "1", "TAILPLAN_PORT": ""}))
        self.assertEqual([], self.messages)

    def test_both_empty_returns_default(self) -> None:
        env = {"PRESSBED_PORT": "", "TAILPLAN_PORT": ""}
        self.assertEqual("", self.resolve(env))
        self.assertEqual("fallback", self.resolve(env, default="fallback"))
        self.assertEqual([], self.messages)

    def test_neither_set_returns_default(self) -> None:
        self.assertEqual("9", self.resolve({}, default="9"))

    def test_value_is_not_stripped(self) -> None:
        self.assertEqual(" x ", self.resolve({"PRESSBED_PORT": " x "}))

    def test_reads_os_environ_by_default(self) -> None:
        from unittest.mock import patch

        with patch.dict("os.environ", {"PRESSBED_PB_TEST_ONLY": "yes"}, clear=False):
            self.assertEqual("yes", brand.resolve_env("PB_TEST_ONLY"))


class ResolveDbPathTests(unittest.TestCase):
    def test_fresh_dir_uses_new_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(Path(tmp) / "pressbed.db", brand.resolve_db_path(tmp))

    def test_legacy_db_is_opened_in_place(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            legacy = Path(tmp) / "tailplan.db"
            legacy.write_bytes(b"x")
            self.assertEqual(legacy, brand.resolve_db_path(Path(tmp)))
            self.assertTrue(legacy.exists())
            self.assertEqual(["tailplan.db"], sorted(p.name for p in Path(tmp).iterdir()))

    def test_both_present_prefers_new(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "tailplan.db").write_bytes(b"old")
            (Path(tmp) / "pressbed.db").write_bytes(b"new")
            self.assertEqual(Path(tmp) / "pressbed.db", brand.resolve_db_path(tmp))


class ResolveConfigDirTests(unittest.TestCase):
    def test_unreadable_home_returns_primary_without_raising(self) -> None:
        with unittest.mock.patch.object(Path, "exists", side_effect=PermissionError(13, "Permission denied")):
            self.assertEqual(
                Path("/root/.pressbed"),
                brand.resolve_config_dir(Path("/root")),
            )

    def test_fresh_home_uses_new_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(Path(tmp) / ".pressbed", brand.resolve_config_dir(tmp))

    def test_legacy_dir_is_kept(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / ".tailplan").mkdir()
            self.assertEqual(Path(tmp) / ".tailplan", brand.resolve_config_dir(Path(tmp)))

    def test_both_present_prefers_new(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / ".tailplan").mkdir()
            (Path(tmp) / ".pressbed").mkdir()
            self.assertEqual(Path(tmp) / ".pressbed", brand.resolve_config_dir(tmp))

    def test_home_defaults_to_user_home(self) -> None:
        from unittest.mock import patch

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(Path, "home", return_value=Path(tmp)),
        ):
            self.assertEqual(Path(tmp) / ".pressbed", brand.resolve_config_dir())


class ResolveCookieTests(unittest.TestCase):
    def test_primary_wins(self) -> None:
        cookies = {"pressbed_session": "new", "tailplan_session": "old"}
        got = brand.resolve_cookie(cookies, brand.SESSION_COOKIE, brand.LEGACY_SESSION_COOKIE)
        self.assertEqual("new", got)

    def test_legacy_fallback(self) -> None:
        cookies = {"tailplan_session": "old"}
        got = brand.resolve_cookie(cookies, brand.SESSION_COOKIE, brand.LEGACY_SESSION_COOKIE)
        self.assertEqual("old", got)

    def test_empty_primary_falls_back(self) -> None:
        cookies = {"pressbed_session": "", "tailplan_session": "old"}
        got = brand.resolve_cookie(cookies, brand.SESSION_COOKIE, brand.LEGACY_SESSION_COOKIE)
        self.assertEqual("old", got)

    def test_missing_or_empty_is_none(self) -> None:
        self.assertIsNone(brand.resolve_cookie({}, "a", "b"))
        self.assertIsNone(brand.resolve_cookie({"a": "", "b": ""}, "a", "b"))


class DraftHeaderTests(unittest.TestCase):
    def test_required_headers_in_all_three_families(self) -> None:
        headers = brand.draft_response_headers("d1", 3)
        self.assertEqual(
            [
                ("Pressbed-Draft-Id", "d1"),
                ("Pressbed-Draft-Version", "3"),
                ("X-Tailplan-Draft-Id", "d1"),
                ("X-Tailplan-Draft-Version", "3"),
                ("X-Postplan-Draft-Id", "d1"),
                ("X-Postplan-Draft-Version", "3"),
            ],
            headers,
        )

    def test_optional_hash_and_chrome(self) -> None:
        headers = dict(brand.draft_response_headers("d1", "4", content_sha256="abc", chrome="on"))
        self.assertEqual("abc", headers["Pressbed-Content-SHA256"])
        self.assertEqual("abc", headers["X-Tailplan-Content-SHA256"])
        self.assertEqual("on", headers["Pressbed-Chrome"])
        self.assertEqual("on", headers["X-Tailplan-Chrome"])
        self.assertEqual("4", headers["Pressbed-Draft-Version"])

    def test_optional_values_are_absent_by_default(self) -> None:
        names = {name for name, _ in brand.draft_response_headers("d1", 1)}
        self.assertNotIn("Pressbed-Content-SHA256", names)
        self.assertNotIn("Pressbed-Chrome", names)
        self.assertNotIn("X-Tailplan-Content-SHA256", names)
        self.assertNotIn("X-Tailplan-Chrome", names)

    def test_canonical_headers_have_no_x_prefix(self) -> None:
        for name in (
            brand.HEADER_DRAFT_ID,
            brand.HEADER_DRAFT_VERSION,
            brand.HEADER_CONTENT_SHA256,
            brand.HEADER_CHROME,
        ):
            self.assertTrue(name.startswith("Pressbed-"))

    def test_no_duplicate_header_names(self) -> None:
        names = [n for n, _ in brand.draft_response_headers("d", 1, content_sha256="h", chrome="c")]
        self.assertEqual(len(names), len(set(names)))


class UserAgentTests(unittest.TestCase):
    def test_cli_agents_match(self) -> None:
        self.assertTrue(brand.is_cli_user_agent("pressbed/0.7.0"))
        self.assertTrue(brand.is_cli_user_agent("tailplan-share/2.0"))
        self.assertTrue(brand.is_cli_user_agent("tailplan/0.6.0"))

    def test_other_agents_do_not(self) -> None:
        self.assertFalse(brand.is_cli_user_agent("Mozilla/5.0 (X11; Linux x86_64)"))
        self.assertFalse(brand.is_cli_user_agent("curl/8.0"))
        self.assertFalse(brand.is_cli_user_agent(""))
        self.assertFalse(brand.is_cli_user_agent(None))


class ConstantTests(unittest.TestCase):
    def test_kdf_labels_are_permanent(self) -> None:
        # Changing these invalidates sessions, view tokens and OIDC state.
        self.assertEqual(b"tailplan-session-v1", brand.SESSION_SECRET_LABEL)
        self.assertEqual("tailplan-{purpose}-v1", brand.KDF_PURPOSE_TEMPLATE)
        self.assertEqual("tailplan-view-v1", brand.KDF_PURPOSE_TEMPLATE.format(purpose="view"))

    def test_meta_name_tuples_list_canonical_first(self) -> None:
        self.assertEqual(("pressbed-ui", "tailplan-ui"), brand.UI_META_NAMES)
        self.assertEqual(("pressbed-theme", "tailplan-theme"), brand.THEME_META_NAMES)
        self.assertEqual(("pressbed-chrome", "tailplan-chrome"), brand.CHROME_META_NAMES)

    def test_prefixes_and_names(self) -> None:
        self.assertEqual("Pressbed", brand.BRAND_NAME)
        self.assertEqual("pressbed", brand.CLI_NAME)
        self.assertEqual("PRESSBED_", brand.ENV_PREFIX)
        self.assertEqual("TAILPLAN_", brand.LEGACY_ENV_PREFIX)
        self.assertEqual(("pb_", "tp_"), (brand.API_KEY_PREFIX, brand.LEGACY_API_KEY_PREFIX))
        self.assertEqual(
            ("pbc_", "tpc_"),
            (brand.CONNECT_CODE_PREFIX, brand.LEGACY_CONNECT_CODE_PREFIX),
        )
        self.assertEqual(
            (".pressbed", ".tailplan"),
            (brand.CONFIG_DIR_NAME, brand.LEGACY_CONFIG_DIR_NAME),
        )
        self.assertEqual(
            ("pressbed.db", "tailplan.db"),
            (brand.DB_FILENAME, brand.LEGACY_DB_FILENAME),
        )

    def test_cookie_names(self) -> None:
        self.assertEqual("pressbed_view", brand.VIEW_COOKIE)
        self.assertEqual("tailplan_view", brand.LEGACY_VIEW_COOKIE)
        self.assertEqual("pressbed_oidc", brand.OIDC_COOKIE)
        self.assertEqual("tailplan_oidc", brand.LEGACY_OIDC_COOKIE)


class SourceHygieneTests(unittest.TestCase):
    def test_parses_as_python_39(self) -> None:
        ast.parse(SOURCE, feature_version=(3, 9))

    def test_imports_only_the_standard_library(self) -> None:
        tree = ast.parse(SOURCE)
        stdlib = set(sys.stdlib_module_names) | {"__future__"}
        roots = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                roots.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(0, node.level)
                roots.add((node.module or "").split(".")[0])
        self.assertEqual(set(), roots - stdlib)


if __name__ == "__main__":
    unittest.main()
