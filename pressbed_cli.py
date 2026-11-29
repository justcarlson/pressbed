"""Pressbed CLI entrypoint. It re-exports `tailplan_cli`, the original module name.

`pressbed` runs the same code as the legacy `tailplan` and `tailplan-share` wrappers.
New code imports `pressbed_cli`; old imports of `tailplan_cli` keep working.
"""
from __future__ import annotations

import tailplan_cli
from tailplan_cli import *  # noqa: F401,F403
from tailplan_cli import main

__all__ = [name for name in dir(tailplan_cli) if not name.startswith("__")]

if __name__ == "__main__":
    raise SystemExit(main())
