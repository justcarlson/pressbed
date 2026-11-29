"""Batch oracle for the differential fuzz test.

Reads a JSON array of HTML documents from stdin. Writes a JSON array with one verdict per
document, from `tailplan_server.validate_html_detailed`. The repo root comes in as argv[1].
"""

import json
import sys

sys.path.insert(0, sys.argv[1])

import tailplan_server as server  # noqa: E402


def verdict(doc: str) -> dict:
    result = server.validate_html_detailed(doc)
    return {
        "ok": result["ok"],
        "codes": sorted({f"{item['level']}:{item['code']}" for item in result["issues"]}),
        "title": result["title"],
        "hasScripts": result["hasScripts"],
    }


docs = json.load(sys.stdin)
json.dump([verdict(doc) for doc in docs], sys.stdout)
