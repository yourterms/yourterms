#!/usr/bin/env python3
"""Check that no repository file contains one of your personal identifiers.

The terms live outside every checkout in `$YOURTERMS_HOME/config/personal-terms.txt` (default
`~/.yourterms`), one per line (blank lines and lines starting with `#` are skipped): your name,
usernames, emails, home paths, machine names, private project names. Matching is case-insensitive.
Without the file the check passes with a one-line notice, so CI and other machines are unaffected.
A hit prints only the file, the line and the term's line number in the terms file, never the term
or the line itself, because an agent may copy check output into a file it writes.

Scans every tracked and untracked, non-ignored file except saved web pages in a study's
`sources/` folder, in a folder scripts/boundary.txt marks `studies`: they are other people's text,
where a common first name or word would match without anything personal in it. Also skips the
folders the repository lists in `scripts/published.txt` (one folder per line, ending in `/`, with
`#` comments), which hold what the maintainer publishes on purpose, as the safety rule
"Nothing secret or personal in git" in the root `AGENTS.md` allows.
"""

import importlib.util
import os
import sys
from pathlib import Path

TERMS = Path(os.environ.get("YOURTERMS_HOME") or "~/.yourterms").expanduser() / "config/personal-terms.txt"

if not TERMS.is_file():
    print("personal: no config/personal-terms.txt in the per-machine folder; skipped")
    sys.exit(0)

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT
SAVED = sync.saved_pages(ROOT)
PUBLISHED_LIST = ROOT / "scripts/published.txt"
PUBLISHED = tuple(
    line.strip() for line in (PUBLISHED_LIST.read_text(encoding="utf-8").splitlines() if PUBLISHED_LIST.is_file() else [])
    if line.strip() and not line.strip().startswith("#")
)

terms = []
for index, raw in enumerate(TERMS.read_text(encoding="utf-8-sig").splitlines(), 1):
    term = raw.strip()
    if term and not term.startswith("#"):
        terms.append((index, term.casefold()))

problems = []
for path in sync.repo_files(ROOT):
    if SAVED.match(path) or path.startswith(PUBLISHED):
        continue
    text = (ROOT / path).read_bytes().decode("utf-8", errors="replace").casefold()
    found = [(index, term) for index, term in terms if term in text]
    shown = "<a file whose path holds a personal term>" if any(t in path.casefold() for _, t in terms) else path
    for number, line in enumerate(text.split("\n"), 1):
        for index, term in found:
            if term in line:
                problems.append(f"{shown}:{number}: personal term on line {index} of personal-terms.txt")
    if not found and shown != path:
        problems.append(f"{shown}: personal term in the file's path")

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
