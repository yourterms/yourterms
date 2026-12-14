#!/usr/bin/env python3
"""Check that the secret scan's allowlists skip no whole file.

A path in a Betterleaks allowlist of .betterleaks.toml skips every finding in that file unless the
allowlist is `condition = "AND"` with a regex or stopword that must match as well, and every file
here is ours to scan. A tree without .betterleaks.toml has nothing to check.
"""

import importlib.util
import sys
import tomllib
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

CONFIG = ".betterleaks.toml"
problems = []
if (ROOT / CONFIG).is_file():
    text = (ROOT / CONFIG).read_text()
    lines = text.split("\n")
    for allowlist in tomllib.loads(text).get("allowlists", []):
        narrowed = allowlist.get("regexes") or allowlist.get("stopwords")
        if allowlist.get("condition", "OR") == "AND" and narrowed:
            continue
        for path in allowlist.get("paths", []):
            number = next((n for n, line in enumerate(lines, 1) if path in line), 1)
            problems.append(f"{CONFIG}:{number}: allowlist path {path!r} skips the whole file; "
                            'add condition = "AND" with a regex or stopword')

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
