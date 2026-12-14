---
description: "Writing repository scripts, checks, git hooks and just recipes."
paths:
  - "scripts/**"
  - "tools/**"
  - ".githooks/**"
  - "justfile"
---

# Scripts

These rules cover the repository's own machinery, not application code in `apps/` or `packages/`.

- Write scripts in Python 3 with the standard library only, run by the machine's `python3`, because a script that needs an install step breaks on a fresh clone and in CI.
- Build a script only where a step is mechanical and easy to get wrong; anything an agent can do from a clear instruction stays an instruction, because every script is code someone keeps working.
- Read structure, as [Scripts read structure](../../docs/prompting.md#keep-changes-local) defines.
- A repository-wide check is one small file in `scripts/checks/` that prints each problem as `path:line: what is wrong` and exits non-zero on failure; `just check` runs every file there except the tests (`test_*.py`), so a new check needs no other registration.
- Tests follow [tests](tests.md). A script's test runs in a temporary folder or temporary git repository, never on the real per-machine folder, and covers the cases where the script must fail as well as where it must pass.
- Never print a secret value or a personal term, not even in an error, because an agent may copy a script's output into a file it writes.
- A git hook never blocks or fails the git command because of its own error: it warns in one line and exits 0, so a broken hook cannot stop work.
- A command people or agents run often gets a `just` recipe with a one-line comment, which `just --list` shows; a one-off stays a plain command.
