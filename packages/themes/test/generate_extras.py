"""Regenerate packages/themes/test/fixtures/extras.json from the Python renderer.

Run from the repository root:  python3 packages/themes/test/generate_extras.py
The fixture holds the theme catalog and renders over every theme, mode, layout and engine.
"""
import hashlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
os.environ.pop("TAILPLAN_THEME_DIR", None)
os.environ.pop("TAILPLAN_TYPOGRAPHY_DIR", None)

import tailplan_themes as themes  # noqa: E402

fixture = json.loads((ROOT / "tests/fixtures/effect_parity/markdown_brief.json").read_text())
ok = [c for c in fixture["cases"] if "body" in c["expected"]]
reading = next(c["input"]["content"] for c in ok if c["input"]["kind"] == "markdown")
brief = next(c["input"]["content"] for c in ok if c["input"]["kind"] == "brief")

cases = []
for engine in ("ui", "legacy"):
    os.environ["TAILPLAN_RENDER_ENGINE"] = engine
    ids = [t["id"] for t in themes.catalog()["themes"]]
    for ident in ["auto"] + ids:
        for mode in (None, "auto", "light", "dark"):
            for layout, content in (("reading", reading), ("brief", brief)):
                entry = {"engine": engine, "theme": ident, "mode": mode, "layout": layout}
                try:
                    doc, frozen = themes.render(content, theme=ident, layout=layout, mode=mode, filename="case.md")
                    entry["expected"] = {"htmlSha256": hashlib.sha256(doc.encode()).hexdigest(),
                                         "htmlBytes": len(doc.encode()), "frozen": frozen}
                except themes.ThemeError as error:
                    entry["expected"] = {"error": str(error)}
                cases.append(entry)

os.environ["TAILPLAN_RENDER_ENGINE"] = "ui"
out = {
    "version": 1,
    "reading": reading,
    "brief": brief,
    "catalog": themes.catalog(),
    "typography": themes.typography_catalog(),
    "renders": cases,
}
(ROOT / "packages/themes/test/fixtures/extras.json").write_text(json.dumps(out, indent=1, sort_keys=True) + "\n")
print(len(cases), "renders")
