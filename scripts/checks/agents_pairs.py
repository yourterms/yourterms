#!/usr/bin/env python3
"""Check that every AGENTS.md has a CLAUDE.md shim containing exactly `@AGENTS.md`, and every CLAUDE.md an AGENTS.md.

Claude Code reads only CLAUDE.md in a folder that has one, so a missing or mixed shim hides
instructions from it (docs/harness-compatibility.md).
"""

import importlib.util
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

problems = []
files = set(sync.repo_files(ROOT))
for path in sorted(files):
    name, folder = Path(path).name, path[: -len(Path(path).name)]
    if name == "AGENTS.md":
        if folder + "CLAUDE.md" not in files:
            problems.append(f"{folder}CLAUDE.md: missing shim next to {path} (run `just sync`)")
    elif name == "CLAUDE.md":
        if folder + "AGENTS.md" not in files:
            problems.append(f"{path}: no AGENTS.md next to it; put the instructions in AGENTS.md")
        elif (ROOT / path).read_text().strip() != "@AGENTS.md":
            problems.append(f"{path}: must contain exactly `@AGENTS.md`; move other text into AGENTS.md")

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
