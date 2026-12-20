#!/usr/bin/env python3
"""Check that the host's one-command installer, apps/runner/release/bootstrap.sh, carries the two things
it copies, as their sources have them: the release keys of packages/protocol/src/release-key.json, as
its allowed signers, and the gVisor lines of help/installing.md's machine step, which it prints when
gVisor is missing.

It copies them because it runs alone, fetched from GitHub before anything of the release is on the
machine. A pass says nothing about whether the keys or the commands work.
"""

import importlib.util
import json
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

SCRIPT = "apps/runner/release/bootstrap.sh"
KEYS = "packages/protocol/src/release-key.json"
PAGE = "help/installing.md"
MACHINE = "### What the machine needs first"


def heredoc(lines: list[str], at: str) -> list[str]:
    """The lines of the first here-document (`<<'EOF'`) on or after the line that holds `at`."""
    found = [n for n, line in enumerate(lines) if at in line]
    start = next((n for n in range(found[0], len(lines)) if lines[n].endswith("<<'EOF'")), None) if found else None
    return lines[start + 1 : lines.index("EOF", start)] if start is not None else []


def first_sh_block(lines: list[str], heading: str) -> list[str]:
    """The lines of the first ```sh block under `heading`, without its indent."""
    if heading not in lines:
        return []
    start = next(n for n in range(lines.index(heading), len(lines)) if lines[n].strip() == "```sh")
    end = next(n for n in range(start + 1, len(lines)) if lines[n].strip() == "```")
    return [line.strip() for line in lines[start + 1 : end]]


script = (ROOT / SCRIPT).read_text().splitlines()
problems = []

keys = json.loads((ROOT / KEYS).read_text())
expected = [f'yourterms-{channel} namespaces="yourterms-{channel}" {key}' for channel in ("latest", "stable") for key in keys[channel]]
if heredoc(script, "signers() {") != expected:
    problems.append(f"{SCRIPT}:1: its allowed signers in signers() differ from {KEYS}; write each key as `yourterms-<channel> namespaces=\"yourterms-<channel>\" <key>`")

block = first_sh_block((ROOT / PAGE).read_text().splitlines(), MACHINE)
printed = [line.strip() for line in heredoc(script, '[ -z "$gvisor" ] || cat')]
if not block or printed != block[1:]:
    problems.append(f"{SCRIPT}:1: the gVisor lines it prints differ from the first ```sh block of {PAGE}, {MACHINE!r}, after its first line")

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
