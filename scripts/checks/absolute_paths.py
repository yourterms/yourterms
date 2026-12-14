#!/usr/bin/env python3
"""Check that current files contain no machine-specific absolute paths.

Every machine clones to a different place, so paths are written relative to the repository root
(or as `~/.yourterms` for the per-machine folder). The folders scripts/boundary.txt marks dated
keep their dated text, which quotes other people's examples, so they are skipped; personal.py
covers your own paths there. A file that does not decode as UTF-8 is not scanned, so a pass says
nothing about binary files.
"""

import importlib.util
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

SKIP = sync.private_paths(ROOT, "dated")
PATTERNS = {
    # `/home/box` is the home of `box`, the user in every agent's computer (apps/runner/README.md).
    "absolute user path": re.compile(r"/(?:Users|home)/(?!box(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+"),
    "temporary-folder path": re.compile(r"/private/(?:tmp|var)/"),
    "Windows user path": re.compile(r"[A-Za-z]:\\+Users\\+"),
}
problems = []

for path in [f for f in sync.repo_files(ROOT) if not sync.under(f, SKIP)]:
    try:
        text = (ROOT / path).read_text()
    except UnicodeDecodeError:
        continue
    for number, line in enumerate(text.split("\n"), 1):
        for label, pattern in PATTERNS.items():
            if pattern.search(line):  # the match is not printed: it may hold a username
                problems.append(f"{path}:{number}: {label}")

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
