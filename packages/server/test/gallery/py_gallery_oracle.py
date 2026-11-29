"""Cross-engine oracle for the gallery port.

Usage: py_gallery_oracle.py <repo-root>

Prints one JSON object with the Python render_gallery, source_html, mixer_css, mixer_html and
wireframes_html output, so the TypeScript test can compare byte for byte.
"""

import json
import sys

repo = sys.argv[1]
sys.path.insert(0, repo)

from tailplan_web import ui_gallery as g  # noqa: E402

print(json.dumps({
    "render": g.render_gallery(""),
    "renderBase": g.render_gallery("https://x.example/base"),
    "source": g.source_html(),
    "sourceBase": g.source_html("https://x.example/base/"),
    "mixerCss": g.mixer_css(),
    "mixerHtml": g.mixer_html(),
    "wireframes": g.wireframes_html(),
}))
