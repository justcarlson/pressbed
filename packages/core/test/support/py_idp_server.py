"""Run `tests/fake_idp.py` as a child process that a TypeScript test drives over stdio.

Usage: py_idp_server.py <repo-root>

The first output line is JSON: {"issuer": ..., "kid": ...}. Then each input line is one JSON
command and each command gets one JSON line back. Commands:

  {"op": "mode", "mode": "normal|redirect|cross-origin|wrong-issuer|large"}
  {"op": "claims", "claims": {...}, "userinfo": {...}|null}
  {"op": "authorize", "url": "<authorization URL>"}     -> {"location": "<redirect URL>"}
  {"op": "id_token", "nonce": "...", "overrides": {...}}
  {"op": "logout_token", "overrides": {...}}
  {"op": "sign", "claims": {...}, "algorithm": "...", "headers": {...}, "other_key": bool}
  {"op": "alg_none", "claims": {...}}
  {"op": "state"}                                          -> requests and token requests
  {"op": "rotate"}                                         -> new signing key, new kid
  {"op": "quit"}
"""

from __future__ import annotations

import base64
import http.client
import json
import sys
from urllib.parse import urlparse

sys.path.insert(0, sys.argv[1] + "/tests")

from cryptography.hazmat.primitives.asymmetric import rsa  # noqa: E402
from fake_idp import CLIENT_ID, CLIENT_SECRET, FakeIdP  # noqa: E402


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def main() -> None:
    idp = FakeIdP()
    print(json.dumps({"issuer": idp.issuer, "kid": idp.kid, "client_id": CLIENT_ID,
                      "client_secret": CLIENT_SECRET}), flush=True)
    for line in sys.stdin:
        command = json.loads(line)
        op = command["op"]
        reply: dict = {"ok": True}
        if op == "mode":
            idp.mode = command["mode"]
        elif op == "claims":
            idp.claims = command["claims"]
            idp.userinfo = command.get("userinfo")
        elif op == "authorize":
            parsed = urlparse(command["url"])
            connection = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=5)
            connection.request("GET", parsed.path + "?" + parsed.query)
            response = connection.getresponse()
            response.read()
            reply = {"status": response.status, "location": response.getheader("Location")}
            connection.close()
        elif op == "id_token":
            overrides = {"nonce": command["nonce"], **command.get("overrides", {})}
            reply = {"token": idp.id_token(**overrides)}
        elif op == "logout_token":
            reply = {"token": idp.logout_token(**command.get("overrides", {}))}
        elif op == "sign":
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048) if command.get("other_key") else None
            reply = {"token": idp.sign(command["claims"], algorithm=command.get("algorithm"), key=key,
                                       headers=command.get("headers"))}
        elif op == "alg_none":
            header = b64(json.dumps({"alg": "none", "typ": "JWT", "kid": idp.kid}).encode())
            reply = {"token": header + "." + b64(json.dumps(command["claims"]).encode()) + "."}
        elif op == "state":
            reply = {"requests": idp.requests, "token_requests": idp.token_requests}
        elif op == "rotate":
            idp.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            idp.kid = command.get("kid", "key-2")
            reply = {"kid": idp.kid}
        elif op == "quit":
            print(json.dumps(reply), flush=True)
            break
        print(json.dumps(reply), flush=True)
    idp.close()


main()
