#!/usr/bin/env python3
"""Check that no Markdown section that agents read is over 16 KB, so one section always fits one tool output.

Covers every `.md` file except those in the folders scripts/boundary.txt marks dated, which are
opened only for past reasoning; an AGENTS.md there still counts. A section runs from a level 1-3 heading (or the start of the file) to the next one;
deeper headings stay inside it, and headings in fenced code do not count. 16 KB is about 4k tokens
of English prose. A pass says nothing about token counts of code-heavy text, whether headings say
what their sections hold, or files outside git's list.
"""

import importlib.util
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

LIMIT = 16 * 1024
SKIP = sync.private_paths(ROOT, "dated")
HEADING = re.compile(r"^\s{0,3}#{1,3}\s")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
problems = []


def check(path, start, size):
    if size > LIMIT:
        problems.append(f"{path}:{start}: section is {size} bytes, over {LIMIT}; split it")


for path in sync.repo_files(ROOT):
    if not path.endswith(".md") or (sync.under(path, SKIP) and Path(path).name != "AGENTS.md"):
        continue
    start, size, fence = 1, 0, None  # fence: the opening fence's run of ` or ~, while inside one
    for number, raw in enumerate((ROOT / path).read_bytes().split(b"\n"), 1):
        line = raw.decode(errors="replace")
        m = FENCE.match(line)
        if fence is None and m and not (m[1][0] == "`" and "`" in m[2]):  # a backtick fence's info string has no backtick
            fence = m[1]
        elif fence is not None:
            if m and m[1][0] == fence[0] and len(m[1]) >= len(fence) and not m[2].strip():
                fence = None
        elif HEADING.match(line):
            check(path, start, size)
            start, size = number, 0
        size += len(raw) + 1
    check(path, start, size)  # the last section, even inside an unclosed fence

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
