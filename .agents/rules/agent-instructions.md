---
description: "Editing agent instructions: the sources in .agents/ and AGENTS.md files versus the generated harness copies."
paths:
  - "AGENTS.md"
  - "CLAUDE.md"
  - "**/AGENTS.md"
  - "**/CLAUDE.md"
  - ".agents/**"
  - ".claude/**"
  - ".codex/**"
  - ".opencode/**"
---

# Agent instruction files

Edit only `.agents/` and the `AGENTS.md` files, then run `just sync` and `just check`, because the harness copies and the root index are generated from them. Formats, generated paths and how to add each kind of file are in [docs/harness-compatibility.md](../../docs/harness-compatibility.md).
