"""Batch oracle for the rewriter differential test.

Reads a JSON array of HTML documents from stdin. For each document it writes the output of every
rewriter in `tailplan_server.py`. The repo root comes in as argv[1].
"""

import json
import sys

sys.path.insert(0, sys.argv[1])

import tailplan_server as server  # noqa: E402

HREFS = ["a.html", "/x", "#f", "?q=1", "b.html?x=1#h", "https://e.test/", "c d.html", "x\\y", ""]


def result(doc: str) -> dict:
    offset, chrome_off = server.find_body_insert(doc)
    bar = server.chrome_bar_html(
        "https://h.test", manage=False, draft_id="d", title="T", version=1,
        return_path="/p", share_url="https://h.test/s",
    )
    return {
        "preview": server.preview_document(doc, "T <&>", "https://i.test/a.png?x=1&y=2", "https://h.test/s"),
        "links": server.make_links_openable(doc),
        "tokens": server.add_view_tokens(doc, "tok123"),
        "bodyInsert": [offset, chrome_off],
        "inject": server.inject_chrome_bar(doc, bar),
    }


def hrefs() -> list:
    return [server.add_view_token(href, "tok") for href in HREFS]


docs = json.load(sys.stdin)
json.dump({"docs": [result(doc) for doc in docs], "hrefs": hrefs()}, sys.stdout)
