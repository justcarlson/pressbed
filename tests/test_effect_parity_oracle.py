"""Parity oracle for the Effect TS rewrite of the Tailplan server.

The Python server is the reference. This file does two jobs.

1. It owns the golden fixtures in `tests/fixtures/effect_parity/`.
   A deterministic generator builds each fixture from the live Python code.
   After a deliberate behavior change, run `python3 tests/test_effect_parity_oracle.py --write`.
   A test fails when a fixture file drifts from the generator output.
   So a change never slips in unseen.
2. It runs black-box smoke tests over HTTP. They use only public routes.
   They run against the Python server in this process.
   They run against a spawned server (`TAILPLAN_SERVER_CMD`, default `python3 tailplan_server.py`).
   They run against a server that already runs (`TAILPLAN_TEST_BASE_URL`).
   A replacement server must pass the same tests and match the same fixtures.

Fixture shape: `{"version": 1, "cases": [{"id": ..., "input": ..., "expected": ...}]}`.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import socket
import struct
import sys
import tempfile
import unittest
import zlib
from contextlib import contextmanager
from pathlib import Path
from typing import ClassVar
from unittest import mock
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
for entry in (str(HERE), str(HERE.parent)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

from auth_harness import (
    SESSION_SECRET,
    TOKEN,
    InProcessServer,
    ServerProcess,
    base_url_target,
    default_server_command,
    raw_http,
)

import tailplan_server as server
import tailplan_themes
import tailplan_ui
from tailplan_ui.color import solve as ui_solve
from tailplan_ui.color import tokens as ui_tokens

FIXTURE_DIR = HERE / "fixtures" / "effect_parity"
FIXTURE_VERSION = 1
AUDIT_KEY = "parity-oracle-audit-key"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


# --------------------------------------------------------------------------------------------
# Fixture plumbing
# --------------------------------------------------------------------------------------------

def sha256(data: str | bytes) -> str:
    return hashlib.sha256(data.encode("utf-8") if isinstance(data, str) else data).hexdigest()


def canonical(document: dict) -> str:
    """Return the exact text of a fixture file: sorted keys, ASCII only, one trailing newline."""
    return json.dumps(document, indent=1, sort_keys=True, ensure_ascii=True) + "\n"


@contextmanager
def pinned_environment():
    """Pin the settings that change the output, so a fixture does not depend on the caller."""
    with mock.patch.dict(os.environ, {"TAILPLAN_RENDER_ENGINE": "ui", "TAILPLAN_AUDIT_HMAC_KEY": AUDIT_KEY}):
        yield


def load_fixture(name: str) -> dict:
    document = json.loads((FIXTURE_DIR / name).read_text(encoding="utf-8"))
    if document.get("version") != FIXTURE_VERSION:
        raise AssertionError(f"{name}: unknown fixture version {document.get('version')!r}")
    return document


def cases_of(name: str) -> dict[str, dict]:
    return {case["id"]: case for case in load_fixture(name)["cases"]}


# --------------------------------------------------------------------------------------------
# HTML validator corpus
# --------------------------------------------------------------------------------------------

def page(body: str, *, head: str = "", title: str = "Case") -> str:
    """Wrap a body in a valid page that has a title and a viewport, so only the body decides."""
    return ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            f"<title>{title}</title>{head}</head><body>{body}</body></html>")


def html_inputs() -> list[tuple[str, str, dict]]:
    """Return (id, html, options) for every validator case. The order is the fixture order."""
    deep_ok = "<div>" * 100 + "x" + "</div>" * 100
    deep_bad = "<div>" * (server.MAX_DEPTH + 40) + "x"
    cases: list[tuple[str, str, dict]] = [
        ("valid-minimal", page("<h1>Hello</h1><p>Plain page.</p>"), {}),
        ("valid-full-document-with-style", page("<main><p class=a>Styled</p></main>",
                                                head="<style>.a{color:#123}</style>"), {}),
        ("no-viewport", "<!doctype html><title>x</title><p>hi", {}),
        ("no-title", '<!doctype html><meta name="viewport" content="width=device-width"><p>hi', {}),
        ("empty-document", "   \n ", {}),
        ("too-large-with-low-limit", page("<p>" + "a" * 400 + "</p>"), {"maxBytes": 200}),
        ("invalid-unicode", "<p>\ud800</p>", {}),
        # Inline scripts and the sandbox CSP mode.
        ("inline-script", page("<script>document.title = 'x'</script>"), {}),
        ("inline-script-sandbox-api", page("<script>localStorage.setItem('a', 'b')</script>"), {}),
        ("inline-script-fetch", page("<script>fetch('/x')</script>"), {}),
        ("external-script", page('<script src="https://cdn.example.test/a.js"></script>'), {}),
        ("module-script", page('<script type="module">import("/x")</script>'), {}),
        ("json-script-block", page('<script type="application/json">{"a": 1}</script>'), {}),
        # script-src-attr: inline event handlers and script URLs.
        ("onclick-handler", page('<button onclick="alert(1)">go</button>'), {}),
        ("onload-body", ('<!doctype html><title>x</title><meta name="viewport" content="width=device-width">'
                        '<body onload="alert(1)"><p>hi</p>'), {}),
        ("javascript-url", page('<a href="javascript:alert(1)">x</a>'), {}),
        ("svg-onload", page('<svg onload="alert(1)"></svg>'), {}),
        # Blocked tags.
        ("blocked-object", page('<object data="x.swf"></object>'), {}),
        ("blocked-embed", page('<embed src="x.swf">'), {}),
        ("blocked-iframe", page('<iframe src="https://example.test/"></iframe>'), {}),
        ("blocked-iframe-srcdoc", page('<iframe srcdoc="&lt;p&gt;x&lt;/p&gt;"></iframe>'), {}),
        ("blocked-form", page('<form action="/x"><input name="a"></form>'), {}),
        ("blocked-base", page("", head='<base href="https://example.test/">'), {}),
        ("meta-refresh", page("", head='<meta http-equiv="refresh" content="0;url=https://example.test/">'), {}),
        # <noscript> parses as markup with scripting off and as text with scripting on.
        ("noscript-plain", page("<noscript><p>Enable JavaScript</p></noscript>"), {}),
        ("noscript-img-onerror", page("<noscript><img src=x onerror=alert(1)></noscript>"), {}),
        ("noscript-attribute-breakout",
         page('<noscript><p title="</noscript><script>alert(1)</script>">x</p></noscript>'), {}),
        ("noscript-in-head", page("<p>x</p>", head='<noscript><link rel="stylesheet" href="https://x.test/a.css">'
                                                    "</noscript>"), {}),
        # Classic and customizable <select>.
        ("select-classic", page("<select><option>One</option><option>Two</option></select>"), {}),
        ("select-modern", page("<select><button><selectedcontent></selectedcontent></button>"
                               "<option>One</option></select>"), {}),
        ("select-with-markup-in-option", page("<select><option><b>x</b></option></select>"), {}),
        ("select-with-script", page("<select><option><script>alert(1)</script></option></select>"), {}),
        ("select-and-noscript", page("<select><noscript><img src=x onerror=alert(1)></noscript></select>"), {}),
        # Foreign content breakouts and double escaping.
        ("svg-style-breakout", page("<svg><style><img src=x onerror=alert(1)></style></svg>"), {}),
        ("svg-script", page("<svg><script>alert(1)</script></svg>"), {}),
        ("mathml-mglyph-breakout",
         page('<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">'), {}),
        ("mathml-annotation-xml",
         page('<math><annotation-xml encoding="text/html"><script>alert(1)</script></annotation-xml></math>'), {}),
        ("double-escaped-script", page("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>"), {}),
        ("nested-script-fragments", page("<scr<script>ipt>alert(1)</scr</script>ipt>"), {}),
        ("comment-tail-breakout", page("<!-- --!><script>alert(1)</script>-->"), {}),
        ("textarea-with-script", page("<textarea><script>alert(1)</script></textarea>"), {}),
        ("title-with-script", ("<!doctype html><title><script>alert(1)</script></title>"
                              '<meta name="viewport" content="width=device-width"><p>x'), {}),
        ("template-with-script", page("<template><script>alert(1)</script></template>"), {}),
        # CSS: url(), escapes, comments, and imports.
        ("css-url-external", page("<p>x</p>", head="<style>body{background:url(https://example.test/a.png)}</style>"), {}),
        ("css-url-javascript", page("<p>x</p>", head="<style>body{background:url(javascript:alert(1))}</style>"), {}),
        ("css-url-escape", page("<p>x</p>", head="<style>body{background:\\75rl(javascript:alert(1))}</style>"), {}),
        ("css-comment-split", page("<p>x</p>", head="<style>body{background:ur/**/l(javascript:alert(1))}</style>"), {}),
        ("css-import", page("<p>x</p>", head='<style>@import url("javascript:alert(1)");</style>'), {}),
        ("css-style-attribute-url", page('<p style="background:url(javascript:alert(1))">x</p>'), {}),
        ("script-type-unknown", page('<script type="text/x-evil">1</script>'), {}),
        ("link-rel-import", page("<p>x</p>", head='<link rel="import" href="a.html">'), {}),
        ("link-href-javascript", page("<p>x</p>", head='<link rel="stylesheet" href="javascript:alert(1)">'), {}),
        ("cdata-declaration", page("<p>x</p><![CDATA[x]]>"), {}),
        ("script-double-escaped", page("<script><!-- <script> alert(1) </script> --></script>"), {}),
        ("css-expression", page('<p style="width:expression(alert(1))">x</p>'), {}),
        ("link-stylesheet-external", page("<p>x</p>", head='<link rel="stylesheet" href="https://example.test/a.css">'), {}),
        # srcset parsing and image hosts.
        ("img-external-host", page('<img src="https://img.example.test/a.png" alt="">'), {}),
        ("img-srcset", page('<img srcset="a.png 1x, https://cdn.example.test/b.png 2x" alt="">'), {}),
        ("img-srcset-data-uri", page('<img srcset="data:image/png;base64,AAAA 1x, https://cdn.example.test/c.png 2x" alt="">'), {}),
        ("picture-source-srcset", page('<picture><source srcset="https://pic.example.test/a.webp 1x">'
                                       '<img src="a.png" alt=""></picture>'), {}),
        ("video-external-source", page('<video><source src="https://media.example.test/a.mp4"></video>'), {}),
        # Duplicate security-sensitive attributes.
        ("duplicate-onclick", page('<p onclick="a()" onclick="b()">x</p>'), {}),
        ("duplicate-href", page('<a href="/ok" href="javascript:alert(1)">x</a>'), {}),
        ("duplicate-http-equiv", page("", head='<meta http-equiv="x" http-equiv="refresh" content="0;url=/">'), {}),
        ("duplicate-srcset", page('<img srcset="a.png 1x" srcset="https://cdn.example.test/z.png 1x" alt="">'), {}),
        # Nesting depth.
        ("nesting-within-limit", page(deep_ok), {}),
        ("nesting-over-limit", deep_bad, {}),
        # Tailplan UI opt-in lint.
        ("tailplan-ui-opt-in", page("<p>x</p>", head='<meta name="tailplan-ui" content="1">'), {}),
        ("tailplan-ui-unknown-theme", page("<p>x</p>", head='<meta name="tailplan-ui" content="theme=nope">'), {}),
    ]
    return cases


def validator_expected(doc: str, options: dict) -> dict:
    max_bytes = options.get("maxBytes", server.MAX_HTML_BYTES)
    result = server.validate_html_detailed(doc, max_bytes=max_bytes)
    issues = []
    for item in result["issues"]:
        entry = {"level": item["level"], "code": item["code"], "count": item["count"]}
        if "line" in item:
            entry["line"], entry["column"] = item["line"], item["column"]
        issues.append(entry)
    pages = [{"path": "index.html", "html": doc}]
    bundled, _meta = server.ui_bundle_pages(pages)
    upload = server.validate_upload(bundled)
    return {
        "ok": result["ok"],
        "issues": issues,
        "codes": [[item["level"], item["code"]] for item in result["issues"]],
        "messagesSha256": sha256(json.dumps([item["message"] for item in result["issues"]])),
        "title": result["title"],
        "hasScripts": result["hasScripts"],
        "bytes": result["bytes"],
        "externalImageHosts": result["externalImageHosts"],
        "csp": server.draft_content_security_policy(allow_inline_scripts=result["hasScripts"]),
        "upload": {"ok": upload["ok"], "codes": sorted({(i["level"], i["code"]) for i in upload["issues"]})},
    }


def build_html_validator() -> dict:
    cases = []
    for ident, doc, options in html_inputs():
        entry = {"doc": doc, **({"options": options} if options else {})}
        cases.append({"id": ident, "input": entry, "expected": validator_expected(doc, options)})
    for case in cases:
        case["expected"]["upload"]["codes"] = [list(code) for code in case["expected"]["upload"]["codes"]]
    return {"version": FIXTURE_VERSION, "cases": cases}


# --------------------------------------------------------------------------------------------
# Markdown and Brief corpus
# --------------------------------------------------------------------------------------------

MARKDOWN_INPUTS: list[tuple[str, str, str]] = [
    ("headings", "markdown",
     ("# Title\n\nIntro with *emphasis*, **strong**, `code` and ~~strike~~.\n\n## Second\n\n### Third\n\n"
     "#### Fourth\n\nLast paragraph.\n")),
    ("code-blocks", "markdown",
     "```python\nprint(\"<b>&amp;</b>\")\n```\n\n~~~\nplain <tag>\n~~~\n\n    indented code\n\nInline `a < b`.\n"),
    ("unsafe-links", "markdown",
     ("[ok](https://example.test/a?x=1&y=2) [js](javascript:alert(1)) [data](data:text/html,x) "
     "[vb](vbscript:x) [rel](/path) [mail](mailto:a@example.test) <https://auto.example.test> "
     "bare https://bare.example.test/x.\n")),
    ("tables", "markdown",
     "| Name | Qty | Note |\n|:-----|----:|:----:|\n| Apple | 3 | `a\\|b` |\n| Pear | 12 | *ripe* |\n"),
    ("blockquotes", "markdown", "> One\n>\n> > Nested **quote**\n\nAfter.\n"),
    ("callouts", "markdown",
     "> [!note] Heads up\n> Body of the note.\n\n> [!warning]\n> Careful here.\n\n> [!summary] Short\n> - a\n> - b\n"),
    ("lists", "markdown",
     "- one\n  - nested\n- two\n\n1. first\n2. second\n\n- [x] done\n- [ ] open\n"),
    ("at-topic-in-markdown", "markdown", "## Segment {at=0:30 topic=intro}\n\nText under a timed heading.\n"),
    ("html-injection", "markdown", "<script>alert(1)</script> & <img src=x onerror=1>\n\n&lt;b&gt; stays text.\n"),
    ("plain-text", "text", "Line one\n<b>not bold</b>\n\n  indented line\n"),
    ("brief-minimal", "brief",
     ("---\nkicker: Test show\ndek: A tiny brief.\nlength: 1:00:00\ntopics: a=Alpha, b=Beta\n---\n\n"
     "# Tiny brief\n\n> [!summary] Short version\n> - One thing happened.\n\n"
     "## Opening {at=0:00 topic=a}\n\n- First point.\n\n## Middle {at=12:34 topic=b}\n\n- Second point.\n")),
    ("brief-source-links", "brief",
     ("---\nkicker: Linked\nsource: https://video.example.test/watch?v=ABC\nsource-label: Watch\nkind: video\n"
     "length: 2:03:04\npeople: Ann, Bo\ntopics: x=Ex, y=Why\nnote: Times are approximate.\n---\n\n"
     "# Linked brief\n\n## Start {at=0:05 topic=x}\n\n- Opens at five seconds.\n\n"
     "## Late {at=1:02:03 topic=y}\n\n> [!notes] Panel notes\n> **Ann:** A remark.\n")),
    ("brief-missing-front-matter", "brief", "# No front matter\n\n## Part {at=0:10}\n\n- text\n"),
    ("brief-error-topic-format", "brief", "---\nkicker: x\ntopics: a\n---\n\n# t\n\n## S {at=0:00}\n\n- x\n"),
    ("brief-error-unknown-topic", "brief",
     "---\nkicker: x\ntopics: a=Alpha\n---\n\n# t\n\n## S {at=0:00 topic=zzz}\n\n- x\n"),
    ("brief-error-source-scheme", "brief", "---\nkicker: x\nsource: javascript:alert(1)\n---\n\n# t\n"),
]

THEME_PAIRS: list[tuple[str, str | None]] = [
    ("warm-editorial", "serif-sans"),
    ("flexoki-light", "all-sans"),
    ("tokyo-night", None),
]


def render_case(kind: str, content: str, theme: str, typography: str | None) -> dict:
    try:
        doc, frozen = tailplan_themes.render(
            content, format="text" if kind == "text" else "markdown", filename="case.md", theme=theme,
            layout="brief" if kind == "brief" else "reading", typography=typography)
    except tailplan_themes.ThemeError as error:
        return {"error": str(error)}
    body = doc[doc.index("<main>") + len("<main>"):doc.rindex("</main>")]
    return {"body": body, "htmlSha256": sha256(doc), "htmlBytes": len(doc.encode("utf-8")), "frozen": frozen}


def build_markdown_brief() -> dict:
    cases = []
    for ident, kind, content in MARKDOWN_INPUTS:
        for theme, typography in THEME_PAIRS:
            cases.append({
                "id": f"{ident}.{theme}.{typography or 'default'}",
                "input": {"kind": kind, "content": content, "filename": "case.md", "theme": theme,
                          "typography": typography},
                "expected": render_case(kind, content, theme, typography),
            })
    return {"version": FIXTURE_VERSION, "cases": cases}


# --------------------------------------------------------------------------------------------
# Pigment tokens and bundler corpus
# --------------------------------------------------------------------------------------------

TOKEN_INPUTS: list[tuple[str, str, object, str]] = [
    # (preset, mode, accent, contrast). accent None means the preset's own seed.
    ("warm-editorial", "light", None, "normal"),
    ("warm-editorial", "dark", None, "normal"),
    ("warm-editorial", "light", None, "more"),
    ("graphite", "light", None, "normal"),
    ("graphite", "dark", None, "normal"),
    ("graphite", "dark", None, "more"),
    ("nord", "light", None, "normal"),
    ("nord", "dark", None, "normal"),
    ("warm-editorial", "light", 200, "normal"),
    ("warm-editorial", "dark", 200, "normal"),
    ("graphite", "light", "#3366cc", "normal"),
    ("nord", "dark", 330, "more"),
    ("warm-editorial", "light", "olive", "normal"),
]

UI_STANDALONE_HEAD = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
                      '<meta name="viewport" content="width=device-width, initial-scale=1">')
BUNDLE_INPUTS: list[tuple[str, str]] = [
    ("opt-in-default", UI_STANDALONE_HEAD + '<meta name="tailplan-ui" content="1"><title>x</title></head>'
                       '<body><main><h1>Plain</h1><p>Text</p></main></body></html>'),
    ("theme-nord-hue-200", UI_STANDALONE_HEAD + '<meta name="tailplan-ui" content="1 theme=nord hue=200">'
                           '<title>x</title></head><body><main><h1>Nord</h1></main></body></html>'),
    ("graphite-dark", UI_STANDALONE_HEAD + '<meta name="tailplan-ui" content="1 theme=graphite mode=dark">'
                      '<title>x</title></head><body><main><h1>Graphite</h1></main></body></html>'),
    ("warm-editorial-olive", UI_STANDALONE_HEAD + '<meta name="tailplan-ui" content="1 accent=olive">'
                             '<title>x</title></head><body><main><h1>Olive</h1></main></body></html>'),
    ("custom-seed", UI_STANDALONE_HEAD + '<meta name="tailplan-ui" content="1 theme=warm-editorial seed=#3366cc">'
                    '<title>x</title></head><body><main><h1>Seed</h1></main></body></html>'),
    ("rich-page", UI_STANDALONE_HEAD + '<meta name="tailplan-ui" content="theme=warm-editorial viz=editorial">'
                  '<title>Plan</title><style>main{max-width:60rem}.card{background:var(--card);'
                  'border:1px solid var(--border)}.bar span{background:var(--chart-1)}</style></head><body><main>'
                  '<header><h1>Plan</h1><p data-clamp="2">Short line.</p></header>'
                  '<section class="grid"><article class="card"><h3>One</h3></article>'
                  '<article class="card" data-ui-accent="cobalt"><h3>Two</h3></article></section>'
                  '<aside class="card" data-ui-theme="nord"><h3>Nested</h3></aside>'
                  '<div class="bar" role="img" aria-label="x"><span></span></div></main></body></html>'),
    ("not-opted-in", UI_STANDALONE_HEAD + "<title>x</title></head><body><p>Stays as it is.</p></body></html>"),
]
BUNDLE_TARGETS = ("standalone", "t3-embed")


def solved_tokens(preset: str, mode: str, accent: object, contrast: str) -> dict:
    values = ui_tokens.mode_tokens("theme", preset, mode, accent=accent, contrast=contrast)
    lightness, chroma, hue = ui_solve.hex_to_oklch(values["primary"])
    return {
        "tokens": dict(sorted(values.items())),
        "primaryOklch": [round(lightness, 4), round(chroma, 4), round(hue, 2)],
    }


def build_ui_bundler() -> dict:
    cases = []
    for preset, mode, accent, contrast in TOKEN_INPUTS:
        label = "seed" if accent is None else str(accent).lstrip("#")
        cases.append({
            "id": f"tokens.{preset}.{mode}.{label}.{contrast}",
            "input": {"op": "tokens", "preset": preset, "mode": mode, "accent": accent, "contrast": contrast},
            "expected": solved_tokens(preset, mode, accent, contrast),
        })
    for ident, doc in BUNDLE_INPUTS:
        for target in BUNDLE_TARGETS:
            bundled, meta = tailplan_ui.bundle(doc, target)
            again, _ = tailplan_ui.bundle(bundled, target)
            cases.append({
                "id": f"bundle.{ident}.{target}",
                "input": {"op": "bundle", "html": doc, "target": target},
                "expected": {"html": bundled, "htmlSha256": sha256(bundled), "htmlBytes": len(bundled.encode()),
                             "meta": meta, "idempotent": again == bundled,
                             "optedIn": tailplan_ui.is_opted_in(doc)},
            })
    return {"version": FIXTURE_VERSION, "cases": cases}


# --------------------------------------------------------------------------------------------
# Preview PNG corpus
# --------------------------------------------------------------------------------------------

PREVIEW_INPUTS: list[tuple[str, str, str]] = [
    ("ascii", "Quarterly plan", "tailplan.example.test"),
    ("ascii-with-subtitle", "Quarterly plan: roadmap, risks and owners", "docs.example.test"),
    ("unicode-fallback", "Caf\u00e9 \u2013 na\u00efve \u201cquotes\u201d \u2026 \u65e5\u672c\u8a9e \U0001f600",
     "caf\u00e9.example.test"),
    ("control-and-space-runs", "  Tabs\tand\n\nnewlines   collapse  ", "example.test"),
    ("long-wrapping-title",
     "A very long title that keeps going so the card must wrap it across several lines and then shrink "
     "the type until it fits inside the frame without running off the edge " * 2, "wrap.example.test"),
    ("long-unbroken-word", "x" * 150, "unbroken.example.test"),
    ("title-over-limit", "word " * 80, "limit.example.test"),
    ("long-domain", "Short title", "a-very-long-subdomain-name.another-long-label.yet-another-label.example.test"),
    ("empty-title", "", "empty.example.test"),
    ("empty-host", "No host", ""),
]


def png_pixels_sha256(data: bytes) -> str:
    """Hash the raw pixels and the header fields.

    The hash is the same for any zlib level and any scanline filter that holds the same pixels.
    """
    assert data.startswith(PNG_MAGIC)
    offset, idat, header = len(PNG_MAGIC), b"", b""
    while offset < len(data):
        (length,) = struct.unpack(">I", data[offset:offset + 4])
        kind = data[offset + 4:offset + 8]
        if kind == b"IHDR":
            header = data[offset + 8:offset + 8 + length]
        elif kind == b"IDAT":
            idat += data[offset + 8:offset + 8 + length]
        offset += 12 + length
    width, height, depth, color, _compression, _filter, interlace = struct.unpack(">IIBBBBB", header)
    assert interlace == 0, "interlaced PNG is not supported"
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color]
    stride = (width * channels * depth + 7) // 8
    step = max(1, channels * depth // 8)
    raw = zlib.decompress(idat)
    assert len(raw) == height * (stride + 1)
    rows: list[bytearray] = []
    previous = bytearray(stride)
    for y in range(height):
        kind = raw[y * (stride + 1)]
        row = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for x in range(stride):
            left = row[x - step] if x >= step else 0
            up = previous[x]
            upper_left = previous[x - step] if x >= step else 0
            if kind == 1:
                row[x] = (row[x] + left) & 255
            elif kind == 2:
                row[x] = (row[x] + up) & 255
            elif kind == 3:
                row[x] = (row[x] + (left + up) // 2) & 255
            elif kind == 4:
                estimate = left + up - upper_left
                distances = (abs(estimate - left), abs(estimate - up), abs(estimate - upper_left))
                nearest = distances.index(min(distances))
                row[x] = (row[x] + (left, up, upper_left)[nearest]) & 255
            else:
                assert kind == 0, f"unknown PNG filter {kind}"
        rows.append(row)
        previous = row
    return sha256(struct.pack(">IIBB", width, height, depth, color) + b"".join(bytes(row) for row in rows))


def build_preview_png() -> dict:
    cases = []
    for ident, title, host in PREVIEW_INPUTS:
        data = server.preview_png(title, host)
        width, height = struct.unpack(">II", data[16:24])
        cases.append({
            "id": ident,
            "input": {"title": title, "host": host},
            "expected": {"bytes": len(data), "sha256": sha256(data), "width": width, "height": height,
                         "pixelSha256": png_pixels_sha256(data)},
        })
    return {"version": FIXTURE_VERSION, "cases": cases}


# --------------------------------------------------------------------------------------------
# Audit wide-event corpus
# --------------------------------------------------------------------------------------------

AUDIT_INPUTS: list[tuple[str, dict]] = [
    ("anonymous-actor", {"event": "draft.upload", "actor": None, "targetType": "draft", "targetId": "abc123def456",
                         "outcome": "success", "detail": {"created": True, "version": 1}}),
    ("local-actor", {"event": "draft.upload", "actor": {"accountId": "local", "apiKeyId": "bootstrap"},
                     "targetType": "draft", "targetId": "abc123def456", "outcome": "success",
                     "detail": {"created": False, "version": 4, "visibility": "link", "workspace": "owner"}}),
    ("member-actor", {"event": "draft.change", "actor": {"accountId": "acct-member-1", "apiKeyId": "oidc"},
                      "targetType": "draft", "targetId": "abc123def456", "outcome": "success",
                      "detail": {"action": "archive"}}),
    ("owner-actor", {"event": "sharing.update", "actor": {"accountId": "acct-admin-1", "apiKeyId": "oidc",
                                                          "instanceRole": "admin"},
                     "targetType": "draft", "targetId": "abc123def456", "outcome": "success",
                     "detail": {"visibility": "workspace", "workspace": "collab"}}),
    ("api-key-actor", {"event": "draft.upload", "actor": {"accountId": "acct-key-1", "apiKeyId": "k0m8ipp5w8om"},
                       "targetType": "draft", "targetId": "abc123def456", "outcome": "success", "detail": {}}),
    ("email-only-actor-normalised", {"event": "auth.login", "actor": {"email": "  Alice@Example.COM "},
                                     "targetType": "account", "targetId": "acct-1", "outcome": "success",
                                     "detail": {"method": "oidc"}}),
    ("anonymous-account", {"event": "draft.view", "actor": {"accountId": "anonymous", "apiKeyId": "anonymous"},
                           "targetType": "draft", "targetId": "abc123def456", "outcome": "success", "detail": {}}),
    ("denied-outcome", {"event": "auth.login", "actor": {"accountId": "acct-member-1"}, "targetType": "other",
                        "targetId": "", "outcome": "denied", "detail": {"method": "oidc", "reason": "no_matching_rule"}}),
    ("failure-outcome", {"event": "auth.login", "actor": None, "targetType": "other", "targetId": None,
                         "outcome": "failure", "detail": {"method": "api_key", "reason": "token"}}),
    ("principal-target-hashed", {"event": "sharing.grant", "actor": {"accountId": "acct-admin-1"},
                                 "targetType": "principal", "targetId": " Zach@Example.com ", "outcome": "success",
                                 "detail": {"type": "email", "role": "viewer", "value": " Zach@Example.com "}}),
    ("unknown-event-name", {"event": "Not A Name!", "actor": None, "targetType": "nonsense", "targetId": "ok-id",
                            "outcome": "success", "detail": {}}),
    ("target-id-with-email-shape", {"event": "draft.view", "actor": None, "targetType": "draft",
                                    "targetId": "someone@example.test", "outcome": "success", "detail": {}}),
    ("ui-detail-fields", {"event": "draft.upload", "actor": {"accountId": "local"}, "targetType": "draft",
                          "targetId": "abc123def456", "outcome": "success",
                          "detail": {"uiVersion": "1.0.0", "uiTheme": "nord", "uiAccent": "#336699", "uiViz": "editorial",
                                     "uiCssBytes": 3813, "customCssBytes": 0, "hasDarkMode": True}}),
    ("ui-detail-custom-theme", {"event": "draft.upload", "actor": {"accountId": "local"}, "targetType": "draft",
                                "targetId": "abc123def456", "outcome": "success",
                                "detail": {"uiVersion": "1.0.0", "uiTheme": "my-own-theme", "uiAccent": "200"}}),
    ("source-address-forms", {"event": "draft.view", "actor": None, "targetType": "draft", "targetId": "abc123def456",
                              "outcome": "success", "detail": {"sourceIp": "2001:0DB8:0000:0000:0000:0000:0000:0001"}}),
    ("source-address-with-scope-id", {"event": "draft.view", "actor": None, "targetType": "draft",
                                      "targetId": "abc123def456", "outcome": "success",
                                      "detail": {"sourceIp": "fe80::1%eth0"}}),
    ("grants-counted", {"event": "draft.upload", "actor": {"accountId": "local"}, "targetType": "draft",
                        "targetId": "abc123def456", "outcome": "success",
                        "detail": {"grants": [{"type": "email", "value": "a@example.test"},
                                              {"type": "group", "value": "staff"}]}}),
    ("secret-shaped-values-dropped", {"event": "draft.upload", "actor": None, "targetType": "draft",
                                      "targetId": "abc123def456", "outcome": "success",
                                      "detail": {"workspace": "password=hunter2", "reason": "free text",
                                                 "action": "rm -rf", "version": -3, "count": True}}),
    ("free-text-never-leaves", {"event": "draft.upload", "actor": {"accountId": "local"}, "targetType": "draft",
                                "targetId": "abc123def456", "outcome": "success",
                                "detail": {"userAgent": "curl/8", "description": "private words", "title": "Secret"}}),
]

HMAC_INPUTS = [
    "account:local", "account:acct-member-1", "email:alice@example.com", "principal:zach@example.com",
    "grant:friend@example.test", "", "unicode:caf\u00e9", "long:" + "x" * 300,
]
HMAC_KEYS = ["parity-key-one", "parity-key-two-\u00fc"]
RUN_ID_RE = re.compile(r"[0-9a-f]{32}")
STARTED_AT_RE = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")


def masked_wide_event(spec: dict) -> dict:
    row = server.audit_wide_event(spec["event"], spec["actor"], spec["targetType"], spec["targetId"],
                                  spec["outcome"], spec["detail"])
    assert RUN_ID_RE.fullmatch(row["run_id"]) and STARTED_AT_RE.fullmatch(row["started_at"]), row
    assert row["release"] == server.TAILPLAN_VERSION, row
    return {**row, "run_id": "<run_id>", "started_at": "<started_at>", "release": "<release>"}


def build_audit_wide_events() -> dict:
    cases = []
    for ident, spec in AUDIT_INPUTS:
        row = masked_wide_event(spec)
        cases.append({"id": "event." + ident, "input": {"op": "wide_event", **spec},
                      "expected": {"row": row, "line": json.dumps(row, separators=(",", ":"), sort_keys=True)}})
    for key in HMAC_KEYS:
        for value in HMAC_INPUTS:
            digest = hmac.new(key.encode(), value.encode(), hashlib.sha256).hexdigest()[:16]
            cases.append({"id": f"hmac.{HMAC_KEYS.index(key)}.{sha256(value)[:8]}",
                          "input": {"op": "hmac", "key": key, "value": value}, "expected": {"hash": digest}})
    return {"version": FIXTURE_VERSION, "cases": cases}


GENERATORS = {
    "html_validator.json": build_html_validator,
    "markdown_brief.json": build_markdown_brief,
    "ui_bundler.json": build_ui_bundler,
    "preview_png.json": build_preview_png,
    "audit_wide_events.json": build_audit_wide_events,
}


def generate(name: str) -> str:
    with pinned_environment():
        return canonical(GENERATORS[name]())


def write_fixtures() -> None:
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    for name in GENERATORS:
        (FIXTURE_DIR / name).write_text(generate(name), encoding="utf-8")
        print(f"wrote {FIXTURE_DIR / name}")


# --------------------------------------------------------------------------------------------
# Fixture tests: every golden file matches the live Python implementation
# --------------------------------------------------------------------------------------------

class FixtureFilesTests(unittest.TestCase):
    """Each file is exactly what the generator makes from the live code."""

    def test_every_fixture_file_matches_the_generator(self) -> None:
        for name in GENERATORS:
            with self.subTest(fixture=name):
                self.assertEqual(generate(name), (FIXTURE_DIR / name).read_text(encoding="utf-8"),
                                 f"{name} drifted. Run: python3 tests/test_effect_parity_oracle.py --write")

    def test_no_stray_fixture_files(self) -> None:
        self.assertEqual(sorted(GENERATORS), sorted(path.name for path in FIXTURE_DIR.glob("*.json")))

    def test_files_are_canonical_and_versioned(self) -> None:
        for name in GENERATORS:
            with self.subTest(fixture=name):
                text = (FIXTURE_DIR / name).read_text(encoding="utf-8")
                document = json.loads(text)
                self.assertEqual(canonical(document), text)
                self.assertEqual(FIXTURE_VERSION, document["version"])
                ids = [case["id"] for case in document["cases"]]
                self.assertEqual(len(ids), len(set(ids)), "case ids must be unique")


class HtmlValidatorFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = load_fixture("html_validator.json")["cases"]

    def test_corpus_size_and_coverage(self) -> None:
        self.assertGreaterEqual(len(self.cases), 40)
        codes = {code for case in self.cases for _level, code in case["expected"]["codes"]}
        for required in ("no-viewport", "no-title", "blocked-tag", "too-deep", "empty", "invalid-unicode",
                         "too-large", "meta-refresh"):
            self.assertIn(required, codes)
        self.assertTrue(any(case["expected"]["hasScripts"] for case in self.cases))
        self.assertTrue(any("script-src-attr 'unsafe-inline'" in case["expected"]["csp"] for case in self.cases))
        self.assertTrue(any("script-src-attr 'none'" in case["expected"]["csp"] for case in self.cases))
        self.assertTrue(any(case["expected"]["externalImageHosts"] for case in self.cases))

    def test_every_case_matches_the_live_validator(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["id"]):
                options = case["input"].get("options", {})
                actual = validator_expected(case["input"]["doc"], options)
                actual["upload"]["codes"] = [list(code) for code in actual["upload"]["codes"]]
                self.assertEqual(case["expected"], actual)

    def test_issue_shape_is_level_and_code(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["id"]):
                for level, code in case["expected"]["codes"]:
                    self.assertIn(level, {"error", "warning"})
                    self.assertRegex(code, r"^[a-z0-9-]+$")
                self.assertEqual(case["expected"]["ok"],
                                 not any(level == "error" for level, _code in case["expected"]["codes"]))

    def test_sandbox_csp_follows_inline_scripts(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["id"]):
                sandboxed = "sandbox allow-scripts" in case["expected"]["csp"]
                self.assertEqual(case["expected"]["hasScripts"], sandboxed)


class MarkdownBriefFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = load_fixture("markdown_brief.json")["cases"]

    def test_matrix_covers_inputs_and_theme_pairs(self) -> None:
        self.assertEqual(len(MARKDOWN_INPUTS) * len(THEME_PAIRS), len(self.cases))
        pairs = {(case["input"]["theme"], case["input"]["typography"]) for case in self.cases}
        self.assertEqual(set(THEME_PAIRS), pairs)

    def test_every_case_matches_the_live_renderer(self) -> None:
        with pinned_environment():
            for case in self.cases:
                with self.subTest(case=case["id"]):
                    spec = case["input"]
                    self.assertEqual(case["expected"],
                                     render_case(spec["kind"], spec["content"], spec["theme"], spec["typography"]))

    def test_unsafe_link_schemes_never_become_anchors(self) -> None:
        for case in self.cases:
            if case["id"].startswith("unsafe-links."):
                body = case["expected"]["body"]
                for scheme in ("javascript:", "vbscript:", "data:"):
                    self.assertNotIn(f'href="{scheme}', body)
                self.assertIn('href="https://example.test/a?x=1&amp;y=2"', body)

    def test_script_text_is_escaped(self) -> None:
        for case in self.cases:
            if case["id"].startswith("html-injection."):
                self.assertNotIn("<script", case["expected"]["body"])

    def test_brief_errors_are_recorded(self) -> None:
        errors = [case for case in self.cases if "error" in case["expected"]]
        self.assertTrue(errors)
        self.assertTrue(all(case["input"]["kind"] == "brief" for case in errors))


class UiBundlerFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = load_fixture("ui_bundler.json")["cases"]

    def test_every_case_matches_the_live_solver_and_bundler(self) -> None:
        expected = {case["id"]: case["expected"] for case in json.loads(generate("ui_bundler.json"))["cases"]}
        self.assertEqual(expected, {case["id"]: case["expected"] for case in self.cases})

    def test_tokens_cover_the_required_presets_modes_and_a_custom_hue(self) -> None:
        tokens = [case["input"] for case in self.cases if case["input"]["op"] == "tokens"]
        self.assertTrue({"warm-editorial", "graphite", "nord"} <= {item["preset"] for item in tokens})
        self.assertTrue({"light", "dark"} <= {item["mode"] for item in tokens})
        self.assertTrue(any(isinstance(item["accent"], int) for item in tokens), "a custom hue")
        self.assertTrue({"normal", "more"} <= {item["contrast"] for item in tokens})

    def test_both_bundler_targets_are_covered_and_differ(self) -> None:
        bundles = {case["id"]: case["expected"] for case in self.cases if case["input"]["op"] == "bundle"}
        for ident, doc in BUNDLE_INPUTS:
            standalone, embed = bundles[f"bundle.{ident}.standalone"], bundles[f"bundle.{ident}.t3-embed"]
            if standalone["optedIn"]:
                self.assertNotEqual(standalone["htmlSha256"], embed["htmlSha256"], ident)
                self.assertTrue(standalone["idempotent"] and embed["idempotent"], ident)
            else:
                # The server only calls the bundler for an opted-in page. The upload test covers that gate.
                self.assertIs(False, standalone["optedIn"], ident)
                self.assertNotIn("tailplan-ui", doc)

    def test_solved_tokens_are_hex_colors(self) -> None:
        for case in self.cases:
            if case["input"]["op"] == "tokens":
                values = case["expected"]["tokens"]
                self.assertTrue(all(ui_solve.is_hex(value) for value in values.values() if value.startswith("#")))
                self.assertIn("primary", values)
                self.assertEqual(3, len(case["expected"]["primaryOklch"]))


def encode_png(pixels: list[bytes], *, color: int, filter_kind: int, level: int = 6) -> bytes:
    """Encode 8-bit rows with one scanline filter. Only for the pixel-hash test."""
    channels = {0: 1, 2: 3, 4: 2, 6: 4}[color]
    width = len(pixels[0]) // channels
    previous = bytes(len(pixels[0]))
    raw = b""
    for row in pixels:
        filtered = bytearray()
        for x, value in enumerate(row):
            left = row[x - channels] if x >= channels else 0
            up = previous[x]
            upper_left = previous[x - channels] if x >= channels else 0
            if filter_kind == 1:
                predicted = left
            elif filter_kind == 2:
                predicted = up
            elif filter_kind == 3:
                predicted = (left + up) // 2
            elif filter_kind == 4:
                estimate = left + up - upper_left
                distances = (abs(estimate - left), abs(estimate - up), abs(estimate - upper_left))
                predicted = (left, up, upper_left)[distances.index(min(distances))]
            else:
                predicted = 0
            filtered.append((value - predicted) & 255)
        raw += bytes([filter_kind]) + bytes(filtered)
        previous = row

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

    header = struct.pack(">IIBBBBB", width, len(pixels), 8, color, 0, 0, 0)
    return PNG_MAGIC + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, level)) + chunk(b"IEND", b"")


class PngPixelHashTests(unittest.TestCase):
    ROWS: ClassVar[list[bytes]] = [bytes((x * 37 + y * 91 + x * y) & 255 for x in range(5 * 4)) for y in range(4)]

    def test_the_hash_ignores_scanline_filter_and_zlib_level(self) -> None:
        hashes = {png_pixels_sha256(encode_png(self.ROWS, color=6, filter_kind=kind, level=level))
                  for kind in range(5) for level in (0, 9)}
        self.assertEqual(1, len(hashes))

    def test_none_and_sub_filters_hash_the_same_pixels(self) -> None:
        none = encode_png(self.ROWS, color=6, filter_kind=0)
        sub = encode_png(self.ROWS, color=6, filter_kind=1)
        self.assertNotEqual(zlib.decompress(none[41:-16]), zlib.decompress(sub[41:-16]), "filtered bytes differ")
        self.assertEqual(png_pixels_sha256(none), png_pixels_sha256(sub))

    def test_changed_pixels_and_other_formats_change_the_hash(self) -> None:
        base = png_pixels_sha256(encode_png(self.ROWS, color=6, filter_kind=1))
        changed = [bytes([self.ROWS[0][0] ^ 1]) + self.ROWS[0][1:], *self.ROWS[1:]]
        self.assertNotEqual(base, png_pixels_sha256(encode_png(changed, color=6, filter_kind=1)))
        rgb = [row[:15] for row in self.ROWS]
        grey = rgb  # same raw bytes, other color type
        self.assertNotEqual(png_pixels_sha256(encode_png(rgb, color=2, filter_kind=0)),
                            png_pixels_sha256(encode_png(grey, color=0, filter_kind=0)))


class PreviewFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = load_fixture("preview_png.json")["cases"]

    def test_every_case_matches_the_live_renderer(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["id"]):
                data = server.preview_png(case["input"]["title"], case["input"]["host"])
                self.assertEqual(case["expected"]["bytes"], len(data))
                self.assertEqual(case["expected"]["sha256"], sha256(data))
                self.assertEqual(case["expected"]["pixelSha256"], png_pixels_sha256(data))
                self.assertEqual((1200, 630), (case["expected"]["width"], case["expected"]["height"]))

    def test_every_input_makes_a_distinct_valid_png(self) -> None:
        digests = set()
        for case in self.cases:
            data = server.preview_png(case["input"]["title"], case["input"]["host"])
            self.assertTrue(data.startswith(PNG_MAGIC))
            self.assertTrue(data.endswith(b"IEND\xaeB`\x82"))
            digests.add(case["expected"]["pixelSha256"])
        # An empty title and "Untitled document" are the same card; nothing else may collide.
        self.assertGreaterEqual(len(digests), len(self.cases) - 1)


class AuditFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = load_fixture("audit_wide_events.json")["cases"]

    def test_every_event_matches_the_live_wide_event_builder(self) -> None:
        with pinned_environment():
            for case in self.cases:
                spec = case["input"]
                if spec["op"] != "wide_event":
                    continue
                with self.subTest(case=case["id"]):
                    row = masked_wide_event(spec)
                    self.assertEqual(case["expected"]["row"], row)
                    self.assertEqual(case["expected"]["line"], json.dumps(row, separators=(",", ":"), sort_keys=True))

    def test_hmac_vectors_match_audit_hash_and_a_reference_hmac(self) -> None:
        for case in self.cases:
            spec = case["input"]
            if spec["op"] != "hmac":
                continue
            with self.subTest(case=case["id"]), mock.patch.dict(os.environ, {"TAILPLAN_AUDIT_HMAC_KEY": spec["key"]}):
                self.assertEqual(case["expected"]["hash"], server.audit_hash(spec["value"]))
                reference = hmac.new(spec["key"].encode(), spec["value"].encode(), hashlib.sha256).hexdigest()
                self.assertEqual(reference[:16], case["expected"]["hash"])

    def test_rows_use_the_standard_names_and_never_hold_secrets_or_addresses(self) -> None:
        for case in self.cases:
            if case["input"]["op"] != "wide_event":
                continue
            row = case["expected"]["row"]
            self.assertTrue(row["event"].startswith("tailplan."), case["id"])
            self.assertEqual(1, row["event_version"])
            self.assertEqual(sorted(row), list(json.loads(case["expected"]["line"])))
            self.assertNotIn("@", case["expected"]["line"], case["id"])
            self.assertNotIn("hunter2", case["expected"]["line"])
            self.assertNotIn("private words", case["expected"]["line"])

    def test_actor_normalisation_vectors(self) -> None:
        rows = {case["id"]: case["expected"]["row"] for case in self.cases if case["input"]["op"] == "wide_event"}
        with mock.patch.dict(os.environ, {"TAILPLAN_AUDIT_HMAC_KEY": AUDIT_KEY}):
            self.assertEqual(server.audit_hash("email:alice@example.com"),
                             rows["event.email-only-actor-normalised"]["actor_hash"])
            self.assertEqual(server.audit_hash("principal:zach@example.com"),
                             rows["event.principal-target-hashed"]["target_id"])
            self.assertEqual(server.audit_hash("grant:zach@example.com"),
                             rows["event.principal-target-hashed"]["grant_hash"])
        self.assertEqual({"local": "local", "anonymous": "anonymous", "owner": "owner", "member": "member",
                          "api_key": "api_key"},
                         {"local": rows["event.local-actor"]["actor_kind"],
                          "anonymous": rows["event.anonymous-account"]["actor_kind"],
                          "owner": rows["event.owner-actor"]["actor_kind"],
                          "member": rows["event.member-actor"]["actor_kind"],
                          "api_key": rows["event.api-key-actor"]["actor_kind"]})
        self.assertEqual("anonymous", rows["event.denied-outcome"]["actor_kind"])
        self.assertEqual("tailplan.other", rows["event.unknown-event-name"]["event"])


# --------------------------------------------------------------------------------------------
# Black-box HTTP smoke tests
# --------------------------------------------------------------------------------------------

HTML_DOC = "<!doctype html><title>Oracle page</title><meta name=viewport content='width=device-width'><p>Body</p>"
POLICY = {
    "legacy_workspace": "owner",
    "default_workspace": "collab",
    "rules": [
        {"match": {"email": "zach@example.test"}, "workspaces": {"collab": "editor"}},
    ],
}
HIGH_LIMITS = {"upload_ip_limit": 100000, "upload_key_limit": 100000}


class Client:
    """Speak plain HTTP to one server handle. It knows nothing about what runs behind the port."""

    def __init__(self, handle, token: str | None = TOKEN) -> None:
        self.handle, self.token = handle, token

    def call(self, path: str, method: str = "GET", payload: object = None, *, token: str | None | bool = True,
             headers: dict | None = None, proxy: bool = False, accept: str = "application/json",
             body: bytes | None = None) -> tuple[int, dict, bytes]:
        request_headers = {"Accept": accept, **(headers or {})}
        credential = self.token if token is True else token
        if credential:
            request_headers["Authorization"] = "Bearer " + credential
        if payload is not None:
            body = json.dumps(payload).encode()
            request_headers["Content-Type"] = "application/json"
        return self.handle.request(path, method, body, request_headers, proxy=proxy)

    def api(self, path: str, method: str = "GET", payload: object = None, **options) -> tuple[int, dict]:
        status, _headers, body = self.call(path, method, payload, **options)
        return status, json.loads(body) if body else {}

    def upload(self, payload: dict, *, expect: tuple[int, ...] = (200, 201), **options) -> dict:
        status, body = self.api("/api/uploads", "POST", payload, **options)
        if status not in expect:
            raise AssertionError(f"upload answered {status}: {body}")
        return body


class ParityMixin:
    """The smoke suite. A subclass makes the server handle in `make_handle`."""

    settings: ClassVar[dict] = {}

    @classmethod
    def make_handle(cls, root: Path, **settings):
        raise NotImplementedError

    @classmethod
    def setUpClass(cls) -> None:
        cls.environment = mock.patch.dict(os.environ, {"TAILPLAN_RENDER_ENGINE": "ui"})
        cls.environment.start()
        cls.temporary = tempfile.TemporaryDirectory()
        cls.handles: list = []
        try:
            cls.shared = cls.spawn("shared", **cls.settings)
        except BaseException:
            cls.tearDownClass()
            raise

    @classmethod
    def tearDownClass(cls) -> None:
        try:
            for handle in cls.handles:
                handle.stop()
        finally:
            try:
                cls.temporary.cleanup()
            finally:
                cls.environment.stop()

    @classmethod
    def spawn(cls, name: str, **settings):
        handle = cls.make_handle(Path(cls.temporary.name) / name, **{**HIGH_LIMITS, **settings}).start()
        cls.handles.append(handle)
        return handle

    def client(self, handle=None, token: str | None = TOKEN) -> Client:
        return Client(handle or self.shared, token)

    # -- probes and catalogues -----------------------------------------------------------------

    def test_healthz_and_readyz(self) -> None:
        client = self.client()
        for path in ("/healthz", "/readyz"):
            status, body = client.api(path, token=None)
            self.assertEqual(200, status, path)
            self.assertIs(True, body["ok"])
            self.assertEqual("tailplan", body["service"])

    def test_theme_typography_and_ui_catalogs(self) -> None:
        client = self.client()
        status, themes = client.api("/api/themes", token=None)
        self.assertEqual(200, status)
        self.assertEqual(1, themes["schemaVersion"])
        expected = tailplan_themes.catalog()
        self.assertEqual({item["id"] for item in expected["themes"]}, {item["id"] for item in themes["themes"]})
        self.assertEqual({item["id"] for item in expected["typography"]}, {item["id"] for item in themes["typography"]})
        status, typography = client.api("/api/typography", token=None)
        self.assertEqual(200, status)
        self.assertEqual({"all-sans", "serif-sans"}, {item["id"] for item in typography["typography"]})
        status, ui = client.api("/api/ui", token=None)
        self.assertEqual(200, status)
        self.assertEqual(tailplan_ui.__version__, ui["version"])
        self.assertTrue(ui["items"])

    # -- uploads and viewing ---------------------------------------------------------------------

    def test_html_upload_and_every_view_route(self) -> None:
        client = self.client()
        result = client.upload({"html": HTML_DOC})
        self.assertEqual(1, result["versionNumber"])
        self.assertEqual(sha256(HTML_DOC), result["fileSha256"])
        draft = result["draftId"]
        status, headers, body = client.call(f"/d/{draft}/raw", token=None, accept="text/html")
        self.assertEqual((200, HTML_DOC.encode()), (status, body))
        self.assertIn("text/html", headers["Content-Type"])
        status, headers, body = client.call(f"/d/{draft}", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertIn(b"<p>Body</p>", body)
        self.assertIn("default-src 'none'", headers["Content-Security-Policy"])
        self.assertIn("script-src 'none'", headers["Content-Security-Policy"])
        status, _headers, body = client.call(f"/d/{draft}/v/1", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertIn(b"<p>Body</p>", body)
        status, _headers, body = client.call(f"/d/{draft}/share", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertIn(b"Oracle page", body)
        status, headers, image = client.call(f"/d/{draft}/preview.png", token=None, accept="image/png")
        self.assertEqual(200, status)
        self.assertEqual("image/png", headers["Content-Type"])
        self.assertEqual(b"\x89PNG\r\n\x1a\n", image[:8])
        self.assertEqual((1200, 630), struct.unpack(">II", image[16:24]))
        self.assertEqual(png_pixels_sha256(server.preview_png("Oracle page", "127.0.0.1")), png_pixels_sha256(image))
        self.assertEqual(404, client.call(f"/d/{draft}/v/9", token=None, accept="text/html")[0])

    def test_invalid_html_is_refused_with_issue_codes(self) -> None:
        client = self.client()
        status, body = client.api("/api/uploads", "POST", {"html": "<title>x</title><iframe src=https://x.test></iframe>"})
        self.assertEqual(422, status)
        self.assertIs(False, body["ok"])
        self.assertIn(("error", "blocked-tag"), {(item["level"], item["code"]) for item in body["issues"]})

    def test_markdown_and_brief_uploads_match_the_rendering_fixture(self) -> None:
        client = self.client()
        cases = load_fixture("markdown_brief.json")["cases"]
        for case in cases:
            spec = case["input"]
            with self.subTest(case=case["id"]):
                payload = {"content": spec["content"], "filename": spec["filename"], "theme": spec["theme"],
                           "format": "text" if spec["kind"] == "text" else "markdown",
                           "layout": "brief" if spec["kind"] == "brief" else "reading"}
                if spec["typography"]:
                    payload["typography"] = spec["typography"]
                status, body = client.api("/api/uploads", "POST", payload)
                if "error" in case["expected"]:
                    self.assertEqual(422, status, body)
                    self.assertEqual(case["expected"]["error"], body["error"])
                    continue
                self.assertEqual(201, status, body)
                self.assertEqual(case["expected"]["htmlSha256"], body["fileSha256"])
                status, _headers, raw = client.call(f"/d/{body['draftId']}/raw", token=None, accept="text/html")
                self.assertEqual(200, status)
                self.assertEqual(case["expected"]["htmlSha256"], sha256(raw))
                self.assertEqual(case["expected"]["htmlBytes"], len(raw))

    def test_html_validation_matches_the_fixture_through_api_check(self) -> None:
        client = self.client()
        for case in load_fixture("html_validator.json")["cases"]:
            if "options" in case["input"]:
                continue
            with self.subTest(case=case["id"]):
                status, report = client.api("/api/check", "POST", {"html": case["input"]["doc"]})
                self.assertEqual(200, status, report)
                self.assertEqual(case["expected"]["upload"]["ok"], report["ok"])
                self.assertEqual(case["expected"]["upload"]["codes"],
                                 sorted([item["level"], item["code"]] for item in report["issues"]))

    def test_tailplan_ui_page_is_bundled_on_upload(self) -> None:
        client = self.client()
        case = cases_of("ui_bundler.json")["bundle.rich-page.standalone"]
        result = client.upload({"html": case["input"]["html"]})
        self.assertEqual(case["expected"]["htmlSha256"], result["fileSha256"])
        status, _headers, raw = client.call(f"/d/{result['draftId']}/raw", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertEqual(case["expected"]["html"], raw.decode())
        plain = cases_of("ui_bundler.json")["bundle.not-opted-in.standalone"]
        self.assertEqual(sha256(plain["input"]["html"]), client.upload({"html": plain["input"]["html"]})["fileSha256"])

    def test_multi_page_folder_upload(self) -> None:
        client = self.client()
        pages = [{"path": "index.html", "html": HTML_DOC.replace("Body", '<a href="about.html">About</a>')},
                 {"path": "about.html", "html": HTML_DOC.replace("Oracle page", "About page")}]
        result = client.upload({"files": pages})
        draft = result["draftId"]
        self.assertEqual(["about.html", "index.html"], sorted(item["path"] for item in result["pages"]))
        status, _headers, body = client.call(f"/d/{draft}/about.html", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertIn(b"<p>Body</p>", body)
        status, _headers, body = client.call(f"/d/{draft}/", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertIn(b'href="about.html"', body)
        self.assertEqual(404, client.call(f"/d/{draft}/missing.html", token=None, accept="text/html")[0])

    def test_idempotency_replay_and_conflict(self) -> None:
        client = self.client()
        key = {"Idempotency-Key": "oracle-key-0001"}
        status, first = client.api("/api/uploads", "POST", {"html": HTML_DOC}, headers=key)
        self.assertEqual(201, status)
        status, again = client.api("/api/uploads", "POST", {"html": HTML_DOC}, headers=key)
        self.assertEqual(200, status)
        self.assertEqual((first["draftId"], first["versionNumber"], first["versionId"]),
                         (again["draftId"], again["versionNumber"], again["versionId"]))
        self.assertIs(True, again["replayed"])
        status, body = client.api("/api/uploads", "POST", {"html": HTML_DOC + "<!-- changed -->"}, headers=key)
        self.assertEqual(409, status)
        self.assertIs(False, body["ok"])
        status, _body = client.api("/api/uploads", "POST", {"html": HTML_DOC}, headers={"Idempotency-Key": "bad key!"})
        self.assertEqual(400, status)

    def test_new_version_of_an_existing_draft(self) -> None:
        client = self.client()
        first = client.upload({"html": HTML_DOC})
        second = client.upload({"html": HTML_DOC.replace("Body", "Body two"), "draftId": first["draftId"]})
        self.assertEqual((first["draftId"], 2), (second["draftId"], second["versionNumber"]))
        status, _headers, body = client.call(f"/d/{first['draftId']}/v/1/raw", token=None, accept="text/html")
        self.assertEqual((200, HTML_DOC.encode()), (status, body))

    # -- authentication ----------------------------------------------------------------------------

    def test_anonymous_and_wrong_token_uploads_are_refused(self) -> None:
        client = self.client()
        self.assertEqual(401, client.api("/api/uploads", "POST", {"html": HTML_DOC}, token=None)[0])
        self.assertEqual(401, client.api("/api/uploads", "POST", {"html": HTML_DOC}, token="not-the-token")[0])
        status, headers, body = client.call("/api/uploads", "POST", {"html": HTML_DOC}, token=None)
        self.assertEqual(401, status)
        self.assertEqual("no-store", headers["Cache-Control"])
        self.assertEqual({"ok": False, "error": "Missing or invalid API token."}, json.loads(body))

    def test_bearer_api_key_identifies_the_caller(self) -> None:
        status, me = self.client().api("/api/me")
        self.assertEqual(200, status)
        self.assertEqual(("local", "bootstrap", "admin"), (me["accountId"], me["apiKeyId"], me["instanceRole"]))

    def test_named_key_create_use_and_revoke(self) -> None:
        client = self.client()
        status, created = client.api("/api/api-keys", "POST", {"name": "ci key"})
        self.assertEqual(201, status)
        key, key_id = created["token"], created["apiKey"]["id"]
        self.assertTrue(key.startswith("pb_"))
        self.assertNotIn(key, json.dumps(client.api("/api/api-keys")[1]))
        self.assertEqual(201, client.api("/api/uploads", "POST", {"html": HTML_DOC}, token=key)[0])
        self.assertEqual(200, client.api(f"/api/api-keys/{key_id}/revoke", "POST", {})[0])
        self.assertEqual(401, client.api("/api/uploads", "POST", {"html": HTML_DOC}, token=key)[0])
        self.assertEqual(401, client.api("/api/me", token=key)[0])

    def test_transfer_encoding_is_refused_and_content_length_is_required(self) -> None:
        handle = self.shared
        head = (f"POST /api/uploads HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {TOKEN}\r\n"
                "Connection: close\r\n").encode()

        def status_of(request: bytes) -> int:
            with socket.create_connection(("127.0.0.1", handle.port), timeout=10) as connection:
                connection.sendall(request)
                reply = b""
                while b"\r\n" not in reply:
                    chunk = connection.recv(4096)
                    if not chunk:
                        break
                    reply += chunk
            return int(reply.split(b" ", 2)[1])

        self.assertEqual(411, status_of(head + b"\r\n"))
        chunked = head + b"Transfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n2\r\n{}\r\n0\r\n\r\n"
        self.assertEqual(400, status_of(chunked))
        both = head + b"Transfer-Encoding: chunked\r\nContent-Length: 2\r\n\r\n{}"
        self.assertEqual(400, status_of(both))

    # -- tags, archive, favourites, search -----------------------------------------------------------

    def test_tags_archive_and_favorite(self) -> None:
        client = self.client()
        draft = client.upload({"html": HTML_DOC, "tags": ["Alpha", "beta"]})["draftId"]
        status, body = client.api(f"/api/drafts/{draft}", "PATCH", {"addTags": ["gamma"], "removeTags": ["beta"]})
        self.assertEqual(200, status)
        self.assertEqual(["alpha", "gamma"], sorted(body["draft"]["tags"]))
        self.assertEqual(draft, next(item["draftId"] for item in client.api("/api/drafts?tag=gamma")[1]["drafts"]))
        status, body = client.api(f"/api/drafts/{draft}", "PATCH", {"archived": True})
        self.assertEqual(200, status)
        self.assertNotIn(draft, [item["draftId"] for item in client.api("/api/drafts?view=active")[1]["drafts"]])
        self.assertIn(draft, [item["draftId"] for item in client.api("/api/drafts?view=archived")[1]["drafts"]])
        self.assertEqual(200, client.api(f"/api/drafts/{draft}", "PATCH", {"archived": False})[0])
        self.assertIn(draft, [item["draftId"] for item in client.api("/api/drafts?view=active")[1]["drafts"]])
        status, body = client.api(f"/api/drafts/{draft}/favorite", "POST", {"favorite": True})
        self.assertEqual((200, True), (status, body["favorite"]))
        self.assertIn(draft, [item["draftId"] for item in client.api("/api/drafts?view=favorites")[1]["drafts"]])
        status, body = client.api(f"/api/drafts/{draft}/favorite", "POST", {"favorite": False})
        self.assertEqual((200, False), (status, body["favorite"]))
        self.assertEqual(400, client.api(f"/api/drafts/{draft}/favorite", "POST", {"favorite": "yes"})[0])
        self.assertEqual(400, client.api(f"/api/drafts/{draft}", "PATCH", {})[0])

    def test_full_text_search(self) -> None:
        client = self.client()
        needle = client.upload({"html": "<title>Zephyrine report</title><p>quokkaflux inventory</p>"})["draftId"]
        other = client.upload({"html": "<title>Other</title><p>unrelated words only</p>"})["draftId"]
        found = [item["draftId"] for item in client.api("/api/drafts?q=quokkaflux")[1]["drafts"]]
        self.assertIn(needle, found)
        self.assertNotIn(other, found)
        by_title = [item["draftId"] for item in client.api("/api/drafts?q=Zephyrine")[1]["drafts"]]
        self.assertIn(needle, by_title)
        self.assertEqual([], client.api("/api/drafts?q=nosuchtermanywhere")[1]["drafts"])

    # -- sharing and visibility --------------------------------------------------------------------------

    def test_sharing_grants_and_visibility_are_enforced(self) -> None:
        handle = self.spawn("sharing", policy=POLICY, viewer_mode="session", max_visibility="authenticated")
        client = self.client(handle)
        draft = client.upload({"html": HTML_DOC, "visibility": "private"})["draftId"]
        status, headers, _body = client.call(f"/d/{draft}", token=None, accept="text/html")
        self.assertEqual(302, status)
        self.assertIn("/auth/sign-in?next=/d/" + draft, headers["Location"])
        self.assertEqual(302, client.call(f"/d/{draft}/raw", token=None, accept="text/html")[0])
        status, body = client.api(f"/api/drafts/{draft}/sharing")
        self.assertEqual(200, status)
        self.assertEqual(("private", "authenticated"), (body["visibility"], body["maxVisibility"]))
        status, body = client.api(f"/api/drafts/{draft}/sharing", "POST", {"visibility": "link"})
        self.assertEqual(422, status, "link exceeds the server maximum")
        status, body = client.api(f"/api/drafts/{draft}/sharing", "POST", {"visibility": "authenticated"})
        self.assertEqual((200, "authenticated"), (status, body["visibility"]))
        status, body = client.api(f"/api/drafts/{draft}/sharing/grants", "POST",
                                  {"type": "email", "value": "Pal@Example.test", "role": "viewer"})
        self.assertEqual(200, status, body)
        self.assertIn(("email", "pal@example.test"), [(g["type"], g["value"]) for g in body["grants"]])
        status, body = client.api(f"/api/drafts/{draft}/sharing/grants", "DELETE",
                                  {"type": "email", "value": "pal@example.test"})
        self.assertEqual(200, status, body)
        self.assertEqual([], body["grants"])
        self.assertEqual(401, client.api(f"/api/drafts/{draft}/sharing", token="no-such-token")[0])

    def test_link_visibility_is_readable_without_sign_in(self) -> None:
        client = self.client()
        link = client.upload({"html": HTML_DOC, "visibility": "link"})["draftId"]
        status, _headers, body = client.call(f"/d/{link}", token=None, accept="text/html")
        self.assertEqual(200, status)
        self.assertIn(b"<p>Body</p>", body)
        for visibility in ("workspace", "private"):
            draft = client.upload({"html": HTML_DOC, "visibility": visibility})["draftId"]
            status, headers, _body = client.call(f"/d/{draft}", token=None, accept="text/html")
            self.assertEqual(302, status, visibility)
            self.assertIn("/auth/sign-in?next=/d/" + draft, headers["Location"])

    def test_session_mode_asks_every_reader_to_sign_in(self) -> None:
        client = self.client(self.spawn("session-mode", viewer_mode="session"))
        draft = client.upload({"html": HTML_DOC, "visibility": "link"})["draftId"]
        status, headers, _body = client.call(f"/d/{draft}", token=None, accept="text/html")
        self.assertEqual(302, status)
        self.assertIn("/auth/sign-in?next=/d/" + draft, headers["Location"])

    # -- passive Tailscale viewer ------------------------------------------------------------------------

    def tailscale_handle(self, name: str):
        return self.spawn(name, proxy=True, trust_tailscale_identity=True, tailscale_viewer=True,
                          owner_login="owner@example.com", redirect_view_base_url="https://viewer.example.test",
                          auth_modes=("api_key", "tailscale"), viewer_mode="session", policy=POLICY)

    def test_passive_tailscale_viewer_on_the_proxy_port(self) -> None:
        handle = self.tailscale_handle("tailscale-viewer")
        client = self.client(handle)
        draft = client.upload({"html": HTML_DOC, "visibility": "private"})["draftId"]
        owner = {"Tailscale-User-Login": "owner@example.com", "Tailscale-User-Name": "Owner"}
        status, _headers, body = client.call(f"/d/{draft}", token=None, proxy=True, accept="text/html", headers=owner)
        self.assertEqual(200, status)
        self.assertIn(b"<p>Body</p>", body)
        stranger = {"Tailscale-User-Login": "stranger@example.com", "Tailscale-User-Name": "Stranger"}
        status, _headers, _body = client.call(f"/d/{draft}", token=None, proxy=True, accept="text/html", headers=stranger)
        self.assertIn(status, {302, 403, 404})
        status, _headers, _body = client.call(f"/d/{draft}", token=None, proxy=True, accept="text/html")
        self.assertIn(status, {302, 403, 404})

    def test_direct_port_redirects_viewers_with_308(self) -> None:
        handle = self.tailscale_handle("tailscale-redirect")
        client = self.client(handle)
        draft = client.upload({"html": HTML_DOC})["draftId"]
        status, headers, _body = client.call(f"/d/{draft}", token=None, accept="text/html")
        self.assertEqual(308, status)
        self.assertEqual(f"https://viewer.example.test/d/{draft}", headers["Location"])
        status, headers, _body = client.call(f"/d/{draft}/raw?x=1", token=None, accept="text/html")
        self.assertEqual(308, status)
        self.assertEqual(f"https://viewer.example.test/d/{draft}/raw?x=1", headers["Location"])
        self.assertEqual(200, client.api("/healthz", token=None)[0], "probes stay on the direct port")

    def test_duplicate_tailscale_login_headers_use_the_first_value(self) -> None:
        """The Python server reads the first `Tailscale-User-Login`. A port must keep that rule."""
        handle = self.tailscale_handle("tailscale-duplicate")
        client = self.client(handle)
        draft = client.upload({"html": HTML_DOC, "visibility": "private"})["draftId"]

        def view(first: str, second: str) -> tuple[int, bytes]:
            request = (f"GET /d/{draft} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/html\r\n"
                       f"Tailscale-User-Login: {first}\r\nTailscale-User-Login: {second}\r\n"
                       "Connection: close\r\n\r\n").encode()
            with socket.create_connection(("127.0.0.1", handle.proxy_port), timeout=10) as connection:
                connection.sendall(request)
                reply = b""
                while chunk := connection.recv(65536):
                    reply += chunk
            return int(reply.split(b" ", 2)[1]), reply

        status, reply = view("owner@example.com", "stranger@example.com")
        self.assertEqual(200, status)
        self.assertIn(b"<p>Body</p>", reply)
        status, reply = view("stranger@example.com", "owner@example.com")
        self.assertIn(status, {302, 403, 404})
        self.assertNotIn(b"<p>Body</p>", reply)


class InProcessParityTests(ParityMixin, unittest.TestCase):
    """The Python server runs inside this process."""

    @classmethod
    def make_handle(cls, root: Path, **settings):
        settings.setdefault("session_secret", SESSION_SECRET)
        return InProcessServer(root, **settings)


class SpawnedServerParityTests(ParityMixin, unittest.TestCase):
    """A child process runs `TAILPLAN_SERVER_CMD`, or `python3 tailplan_server.py` when it is unset."""

    @classmethod
    def make_handle(cls, root: Path, **settings):
        settings.setdefault("session_secret", SESSION_SECRET)
        return ServerProcess(root, default_server_command(), **settings)


class _RunningServer:
    """A handle for a server that already runs. It only talks to the base URL."""

    def __init__(self, url: str) -> None:
        from urllib.parse import urlparse
        parsed = urlparse(url)
        if parsed.scheme == "https":
            raise unittest.SkipTest("TAILPLAN_TEST_BASE_URL must use http: the raw client has no TLS")
        self.host, self.port, self.proxy_port = parsed.hostname or "127.0.0.1", parsed.port or 80, 0

    def start(self):
        return self

    def stop(self) -> None:
        return None

    def request(self, path, method="GET", body=None, headers=None, *, proxy=False):
        if proxy:
            raise unittest.SkipTest("the proxy port is not part of a base URL")
        return raw_http(self.port, method, path, body, headers, host=self.host)


class BaseUrlSmokeTests(unittest.TestCase):
    """Check a server by its base URL.

    `TAILPLAN_TEST_BASE_URL` (and `TAILPLAN_TEST_TOKEN`) point at a server that already runs.
    When it is unset, the class starts its own server and uses the same URL path, so CI skips nothing.
    """

    own_server: ClassVar[object | None] = None
    base_url: ClassVar[str] = ""
    token: ClassVar[str | None] = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temporary.cleanup)
        if base_url_target():
            cls.base_url = base_url_target() or ""
            cls.token = os.environ.get("TAILPLAN_TEST_TOKEN") or None
            return
        cls.own_server = ServerProcess(Path(cls.temporary.name), default_server_command()).start()
        cls.addClassCleanup(cls.own_server.stop)
        cls.base_url = f"http://127.0.0.1:{cls.own_server.port}"
        cls.token = TOKEN

    def setUp(self) -> None:
        self.handle = _RunningServer(self.base_url)

    def test_probes_and_catalogs(self) -> None:
        client = Client(self.handle, None)
        for path in ("/healthz", "/readyz"):
            status, body = client.api(path)
            self.assertEqual((200, True, "tailplan"), (status, body["ok"], body["service"]), path)
        self.assertEqual(1, client.api("/api/themes")[1]["schemaVersion"])
        self.assertEqual({"all-sans", "serif-sans"}, {item["id"] for item in client.api("/api/typography")[1]["typography"]})
        self.assertTrue(client.api("/api/ui")[1]["items"])

    def test_anonymous_upload_is_refused(self) -> None:
        status, _body = Client(self.handle, None).api("/api/uploads", "POST", {"html": HTML_DOC})
        self.assertIn(status, {401, 403})

    def test_upload_round_trip(self) -> None:
        if not self.token:
            self.skipTest("Set TAILPLAN_TEST_TOKEN to upload")  # only when a server URL is given without a token
        client = Client(self.handle, self.token)
        result = client.upload({"html": HTML_DOC})
        self.assertEqual(sha256(HTML_DOC), result["fileSha256"])
        path = "/d/" + quote(result["draftId"])
        status, _headers, body = client.call(path + "/raw", accept="text/html")
        self.assertEqual((200, HTML_DOC.encode()), (status, body))


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Write or check the Effect parity golden fixtures.")
    parser.add_argument("--write", action="store_true", help="regenerate the fixture files from the live code")
    parser.add_argument("--check", action="store_true", help="exit 1 when a fixture file drifted")
    arguments = parser.parse_args(argv)
    if arguments.write:
        write_fixtures()
        return 0
    drifted = [name for name in GENERATORS
               if not (FIXTURE_DIR / name).exists() or (FIXTURE_DIR / name).read_text(encoding="utf-8") != generate(name)]
    for name in drifted:
        print(f"drifted: {name}", file=sys.stderr)
    return 1 if drifted and arguments.check else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
