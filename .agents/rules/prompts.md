---
description: "Prompt quality for every file an AI agent or model follows, including the product's own prompts."
paths:
  - "AGENTS.md"
  - "**/AGENTS.md"
  - ".agents/**"
  - "**/BRIEF.md"
  - "**/*brief.md"
  - "apps/*/prompts/**"
  - "apps/*/evals/**"
---

# Prompts

Read [docs/prompting.md](../../docs/prompting.md) before editing, and keep the change within its standard, because every agent that loads the file follows what it says, flaws included. A fresh `prompt-reviewer` checks the change before it merges, and its pull request needs the maintainer's approval of its head, because his standing approval in the root `AGENTS.md` leaves changes to agents' rules and instruction files to him; say both when you hand the change over.
