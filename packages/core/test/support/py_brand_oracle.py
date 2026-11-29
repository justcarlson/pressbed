"""Print the brand constants and a few helper results of `pressbed_brand.py` as JSON.

Usage: py_brand_oracle.py <repo-root>
"""

from __future__ import annotations

import json
import sys

sys.path.insert(0, sys.argv[1])

import pressbed_brand as brand  # noqa: E402

constants = {}
for name in dir(brand):
    value = getattr(brand, name)
    if name.isupper() and not name.startswith("_"):
        if isinstance(value, bytes):
            value = list(value)
        elif isinstance(value, tuple):
            value = list(value)
        constants[name] = value

ENV = {"PRESSBED_A": "new", "TAILPLAN_A": "old", "TAILPLAN_B": "legacy", "PRESSBED_C": "same", "TAILPLAN_C": "same"}
env_cases = {}
for suffix in ["A", "B", "C", "D"]:
    warnings: list[str] = []
    try:
        value = brand.resolve_env(suffix, environ=ENV, default="dflt", warn=warnings.append, warned_keys=set())
        env_cases[suffix] = {"value": value, "warnings": warnings}
    except ValueError as error:
        env_cases[suffix] = {"error": str(error)}

headers = {
    "plain": brand.draft_response_headers("d1", 3),
    "full": brand.draft_response_headers("d1", "4", content_sha256="abc", chrome="on"),
}
agents = {
    agent: brand.is_cli_user_agent(agent)
    for agent in ["pressbed/1.0", "tailplan/0.6", "tailplan-share/1", "curl/8", "", "Pressbed/1"]
}
cookies = {
    "both": brand.resolve_cookie({"p": "x", "l": "y"}, "p", "l"),
    "legacy": brand.resolve_cookie({"p": "", "l": "y"}, "p", "l"),
    "none": brand.resolve_cookie({}, "p", "l"),
}
print(json.dumps({"constants": constants, "env": env_cases, "headers": headers, "agents": agents,
                  "kdf": brand.KDF_PURPOSE_TEMPLATE.replace("{purpose}", "view"), "cookies": cookies}))
