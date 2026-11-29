"""Cross-engine oracle for the Effect Store tests.

Usage: py_store_oracle.py <repo-root> <mode> <data-dir> [<json-args>]

`seed` creates drafts, versions, tags, grants, sessions, API keys, device codes and audit events with
the Python `tailplan_server.Store`. `verify` re-opens the folder with the Python Store and prints what
it sees, so the TypeScript tests can compare. `ddl` prints the Python schema statements.
Every mode prints one JSON object on stdout.
"""

import hashlib
import io
import json
import sqlite3
import sys
from pathlib import Path

repo, mode, data_dir = sys.argv[1], sys.argv[2], sys.argv[3]
args = json.loads(sys.argv[4]) if len(sys.argv) > 4 else json.loads(sys.stdin.read() or "{}")
sys.path.insert(0, repo)

import tailplan_server as ts  # noqa: E402

ts.Store.audit_stream = io.StringIO()
BASE = "http://127.0.0.1:8080"


def page(title: str, body: str) -> str:
    return f"<!doctype html><html><head><title>{title}</title></head><body>{body}</body></html>"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def seed() -> dict:
    store = ts.Store(Path(data_dir))
    alpha_v1 = page("Alpha plan", "<p>alpha needle café 中文</p>")
    alpha_v2 = page("Alpha plan", "<p>alpha second revision zebra</p>")
    first = store.upsert(
        alpha_v1, "alpha.html", None, BASE, "key-alpha-1",
        account_id="local", tags=["plan", "q4"], favorite=True,
        metadata={"repoHost": "github.com", "repoOrg": "acme", "repoName": "alpha"},
    )
    draft_id = first["draftId"]
    store.upsert(alpha_v2, "alpha.html", draft_id, BASE, "key-alpha-2", account_id="local")
    docs = store.upsert(
        None, "site", None, BASE, "key-site-1", account_id="local",
        files=[
            {"path": "index.html", "html": page("Docs home", "<a href='guide.html'>guide</a>")},
            {"path": "guide.html", "html": page("Guide", "<p>guide walrus</p>")},
        ],
        slug="docs-site",
    )
    store.ensure_account("acct-2", "Second Account")
    other = store.upsert(
        page("Other note", "<p>other private wombat</p>"), "other.html", None, BASE, None,
        account_id="acct-2",
    )
    store.add_grant(draft_id, "email", "bob@example.com", "viewer", "local")
    store.add_grant(draft_id, "tailscale_login", "carol@github", "editor", "local")
    store.set_sharing(draft_id, visibility="workspace")
    key = store.create_key("local", "ci key", 3600)
    session = store.create_session(account_id="local", auth_method="oidc", csrf="csrf-token", ttl=3600)
    device = store.start_device_login("py-cli")
    connect = store.create_connect_code("local")
    store.upsert_principal(
        issuer="https://idp.example.com", subject="sub-1", account_id="local",
        email="alice@example.com", email_verified=True, display_name="Alice",
        groups=["eng"], instance_role=None, workspaces={"default": "editor"},
    )
    store.audit(
        "draft.publish", actor={"accountId": "local", "email": "alice@example.com"},
        target_type="draft", target_id=draft_id, detail={"version": 2},
    )
    return {
        "draftId": draft_id,
        "docsId": docs["draftId"],
        "otherId": other["draftId"],
        "alphaV1Sha": sha(alpha_v1.encode()),
        "alphaV2Sha": sha(alpha_v2.encode()),
        "key": key,
        "session": session,
        "device": device,
        "connect": connect,
        "dbPath": str(store.db_path),
    }


def verify() -> dict:
    store = ts.Store(Path(data_dir))
    connection = sqlite3.connect(str(store.db_path))
    quick = [row[0] for row in connection.execute("PRAGMA quick_check").fetchall()]
    user_version = connection.execute("PRAGMA user_version").fetchone()[0]
    tables = sorted(
        row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
    )
    triggers = sorted(
        row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    )
    connection.close()
    store.check_ready()
    live = store.list_drafts("local", BASE, include_archived=True)
    result: dict = {
        "quickCheck": quick,
        "userVersion": user_version,
        "tables": tables,
        "triggers": triggers,
        "drafts": sorted(
            (d["draftId"], d["title"], d["versionCount"], sorted(d.get("tags", [])), bool(d.get("favoritedAt")))
            for d in live
        ),
    }
    pages = {}
    for draft_id in args.get("draftIds", []):
        draft = store.resolve_draft(draft_id)
        versions = {}
        for number in range(1, int(draft["latestVersionNumber"]) + 1):
            _draft, _version, doc, _scripts, _redirect = store.get_page(draft_id, number, "")
            versions[str(number)] = sha(doc.encode()) if doc is not None else None
        pages[draft_id] = versions
    result["pages"] = pages
    result["search"] = {
        term: sorted(store.search_fts("local", term))
        for term in args.get("terms", [])
    }
    result["grants"] = {
        draft_id: sorted((g["type"], g["value"], g["role"]) for g in store.list_grants(draft_id))
        for draft_id in args.get("draftIds", [])
    }
    result["audit"] = [
        (row["event"], row["targetId"], row["outcome"]) for row in reversed(store.list_audit(limit=50))
    ]
    result["authenticated"] = {
        label: bool(store.authenticate(token, "bootstrap-secret"))
        for label, token in args.get("tokens", {}).items()
    }
    result["sessions"] = {
        label: bool(store.session_record(session_id))
        for label, session_id in args.get("sessions", {}).items()
    }
    return result


def ddl() -> dict:
    return {"statements": {str(k): list(v) for k, v in ts._SCHEMA_STATEMENTS.items()}}


def fingerprint() -> dict:
    return {
        "texts": [
            json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            for value in args["values"]
        ]
    }


def pages_text() -> dict:
    return {"texts": [ts.extract_pages_text(iter(group)) for group in args["groups"]]}


def parse_query() -> dict:
    out = []
    for text in args["queries"]:
        parsed = ts.parse_dashboard_query(text)
        out.append({key: sorted(value) if isinstance(value, set) else value
                    for key, value in parsed.items()})
    return {"parsed": out}


def limiters() -> dict:
    """Replay a scripted sequence against the Python limiters with a fake monotonic clock."""
    now = [0.0]
    original = ts.time.monotonic
    ts.time.monotonic = lambda: now[0]
    try:
        rate, miss = ts.RateLimiter(), ts.MissLimiter()
        out = []
        for step in args["steps"]:
            now[0] = step["t"]
            call ={"allow": rate.allow, "wait": miss.wait, "record": miss.record}[step["op"]]
            out.append(call(step["key"], step["max"], step["window"]) or 0)
        return {"results": out}
    finally:
        ts.time.monotonic = original


print(json.dumps({"seed": seed, "verify": verify, "ddl": ddl, "limiters": limiters,
                  "fingerprint": fingerprint, "pagesText": pages_text,
                  "parseQuery": parse_query}[mode](), ensure_ascii=False))
