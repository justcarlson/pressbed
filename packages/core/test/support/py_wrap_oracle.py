"""Wrap each (text, width) pair with `textwrap.wrap` as the preview card does.

Reads JSON [[text, width], ...] on stdin and prints JSON [[line, ...], ...].
"""

import json
import sys
import textwrap

pairs = json.load(sys.stdin)
print(json.dumps([textwrap.wrap(text, width=width, break_long_words=True, break_on_hyphens=False)
                  for text, width in pairs]))
