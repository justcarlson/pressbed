"""Regenerate ui_extras.json from the Python tailplan_ui package.

Run from the repository root:

    python3 packages/ui/test/fixtures/generate_extras.py

The TypeScript port in packages/ui must reproduce every value in the file exactly.
"""
from __future__ import annotations

import difflib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))

from tailplan_ui import icons, lint, registry  # noqa: E402
from tailplan_ui.bundler import bundle  # noqa: E402
from tailplan_ui.cli import verify_html  # noqa: E402
from tailplan_ui.color import tokens as T  # noqa: E402
from tailplan_ui.color import validate as V  # noqa: E402

HEAD = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">')


def page(head_extra: str, body: str, html_attrs: str = "") -> str:
    return (f'<!doctype html><html lang="en"{html_attrs}><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">{head_extra}'
            f'<title>x</title></head><body><main>{body}</main></body></html>')


OPT = '<meta name="tailplan-ui" content="1">'
unsafe = page(OPT, '<script>x</script><form><input onclick="x()"></form>'
                   '<a href="java&#9;script:alert(1)">x</a><a href="  JAVASCRIPT:1">y</a><img src="vbscript:x">'
                   '<!-- <script>no</script> --><textarea><script>no</script></textarea>')
bundled = bundle(page(OPT, '<div data-slot="stat-strip"><div data-slot="stat"></div></div>'))[0]
stale = bundled.replace('data-tailplan-ui="1.0.0"', 'data-tailplan-ui="0.9.0"', 1)

samples = json.loads((Path(__file__).parent / "lint_inputs.json").read_text(encoding="utf-8"))
verify_pages = samples + [
    unsafe,
    bundled,
    stale,
    page("", '<p>No opt in</p>'),
    page(OPT, '<div data-slot="statt"></div><div data-slot="card"></div>', ' data-ui-theme="nope" data-ui-accent="zzz"'),
    page('<meta name="tailplan-ui" content="1" data-ui-seed="not-a-color">', '<p>x</p>'),
    page('<meta name="tailplan-ui" content="bogus=1">', '<p>x</p>'),
]


def norm(item: dict) -> dict:
    return {"code": item["code"], "message": item["message"], "line": item.get("line")}


def verify(html: str) -> dict:
    r = verify_html(html)
    return {"optedIn": r["optedIn"], "bundled": r["bundled"], "slotCount": r["slotCount"], "slots": r["slots"],
            "errors": [norm(i) for i in r["errors"]], "warnings": [norm(i) for i in r["warnings"]]}


def lint_issue(item: dict) -> dict:
    return {"code": item["code"], "message": item["message"], "fix": item.get("fix"), "line": item.get("line")}


slots = sorted(registry.known_slots())
words = ["statt", "stat-valu", "carrd", "btn", "kbdd", "", "zzzz", "prose", "device-scren", "option", "stat", "cardd-header"]

good = T.mode_tokens("theme", "graphite", "light")
bad = {**good, "background": "#777777", "foreground": "#888888", "primary": "#cccccc", "chart-1": "#7a7a7a"}
bad_more = {**good, "muted-foreground": "#999999"}
greys = ["#777777"] * 8

json_values = [
    {"a": [1, 2, {"b": None, "c": True}], "z": "é☃😀\u007f", "m": {}, "n": [], "ké": -2, "f": 0.5},
    ["x", {"b": 1, "a": 2}],
    "plain",
    3,
]

doc = {
    "lint": [{"html": h, "issues": [lint_issue(i) for i in lint.lint(h)]} for h in samples],
    "verify": [{"html": h, **verify(h)} for h in verify_pages],
    "catalog": registry.catalog(),
    "knownSlots": slots,
    "iconNames": icons.icon_names(),
    "iconSpriteAll": icons.icon_sprite(),
    "iconSpriteSome": {"names": icons.icon_names()[:3] + icons.icon_names()[:1], "sprite": icons.icon_sprite(icons.icon_names()[:3] + icons.icon_names()[:1])},
    "difflib": [{"word": w, "n": n, "matches": difflib.get_close_matches(w, slots, n=n)} for w in words for n in (1, 3)],
    "validate": {
        "all": V.validate_all(),
        "bad": V.check_mode(bad, label="t:"),
        "badMore": V.check_mode(bad_more, contrast="more", label="m:"),
        "good": V.check_mode(good),
        "greys": V.check_cvd(greys, "g:"),
        "badTokens": bad,
        "badMoreTokens": bad_more,
    },
    "json": [{"value": v,
              "plain": json.dumps(v),
              "indent2": json.dumps(v, indent=2),
              "compactSorted": json.dumps(v, sort_keys=True, separators=(",", ":")),
              "sorted": json.dumps(v, sort_keys=True)} for v in json_values],
}
(Path(__file__).parent / "ui_extras.json").write_text(json.dumps(doc, indent=1, ensure_ascii=True) + "\n", encoding="utf-8")
print("wrote ui_extras.json")
