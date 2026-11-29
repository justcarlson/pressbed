---
name: tailplan
description: >-
  Legacy name of the Pressbed skill. Use the pressbed skill to publish plans,
  reports, and static HTML files to a private Pressbed server.
metadata:
  visibility: exported
---

# Tailplan (legacy)

Tailplan is now Pressbed. Use the `pressbed` skill in `skills/pressbed/SKILL.md`.

Connect to a server and install the new skill with one command:

```sh
npx -y pressbed connect https://plans.example.ts.net
```

The old `tailplan` and `tailplan-share` commands still work. They print a deprecation notice on stderr.
Their commands and options match `pressbed`. Publish with `pressbed upload FILE --new --tag <stream>`.
Existing `TAILPLAN_*` variables, `~/.tailplan/` folders, `tp_` keys, and SSH setups stay supported.

Always return a Pressbed URL when the user asks for a plan or draft URL.
Do not return only the path to a Markdown source file as a fallback.
