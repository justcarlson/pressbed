"""Pressbed server entrypoint. It re-exports `tailplan_server`, the original module name.

`pressbed-server` and `tailplan-server` run the same code. New code imports
`pressbed_server`; old imports of `tailplan_server` keep working.
"""
from __future__ import annotations

import tailplan_server
from tailplan_server import *  # noqa: F401,F403
from tailplan_server import main

__all__ = [name for name in dir(tailplan_server) if not name.startswith("__")]

if __name__ == "__main__":
    raise SystemExit(main())
