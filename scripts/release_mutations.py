#!/usr/bin/env python3
"""Shows that every check in the release gate has a test: removes each check from a scratch copy of
release.py in turn, runs test_release.py against it, and prints which tests failed. A check whose
removal fails no test is a gap, and the script then exits 1. The full tier runs it (full.yml).

  python3 scripts/release_mutations.py

The checks are found, not listed, so a change to release.py needs no change here: each
`raise Refused(...)`, replaced by `pass`, and each filter in a GitHub query (`?name=` or `&name=`),
renamed so that GitHub, which ignores a filter it does not know, no longer applies it.
"""

from __future__ import annotations

import ast
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILES = ["release.py", "test_release.py"]
# Query parameters that choose a page, not what GitHub answers about.
NOT_FILTERS = {"per_page", "page"}
# A mutant whose tests run longer than this, as in a loop that never ends, counts as caught.
TIMEOUT = 120


def raises(source: str) -> list[tuple[str, str]]:
    """Each `raise Refused(...)` removed: a name for it and the changed source."""
    lines = source.split("\n")
    found = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call) and getattr(node.exc.func, "id", "") == "Refused":
            indent = re.match(r"\s*", lines[node.lineno - 1])[0]
            mutated = "\n".join([*lines[: node.lineno - 1], f"{indent}pass", *lines[node.end_lineno :]])
            message = ast.get_source_segment(source, node.exc.args[0])[:60] if node.exc.args else ""
            found.append((f"line {node.lineno}: raise Refused({message})", mutated))
    return found


def filters(source: str) -> list[tuple[str, str]]:
    """Each query filter in a string of release.py made unknown to GitHub."""
    found = []
    for match in re.finditer(r"(?<=[?&])([a-z_]+)=", source):
        if match[1] not in NOT_FILTERS:
            line = source.count("\n", 0, match.start()) + 1
            found.append((f"line {line}: query without {match[1]}=", f"{source[: match.start()]}ignored_{source[match.start() :]}"))
    return found


def failing_tests(mutated: str) -> list[str]:
    with tempfile.TemporaryDirectory() as scratch:
        for file in FILES:
            shutil.copy(HERE / file, Path(scratch) / file)
        (Path(scratch) / "release.py").write_text(mutated)
        try:
            run = subprocess.run([sys.executable, "-m", "unittest", "test_release"], cwd=scratch, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            return ["timed out"]
    # "FAIL: test_refuses (test_release.Publish.test_refuses) [case]" names Publish.test_refuses.
    failed = re.findall(r"^(?:FAIL|ERROR): \S+ \(test_release\.(\w+\.\w+)\)", run.stderr, re.MULTILINE)
    return sorted(set(failed))


def main() -> int:
    source = (HERE / "release.py").read_text()
    if failing_tests(source):
        print("release_mutations: test_release.py fails on release.py as it is; fix that first", file=sys.stderr)
        return 1
    cases = [*raises(source), *filters(source)]
    with ThreadPoolExecutor(max_workers=os.cpu_count() or 4) as pool:
        results = list(pool.map(lambda case: failing_tests(case[1]), cases))
    print("| Check removed | Failing tests |\n|---|---|")
    for (name, _), failed in zip(cases, results):
        print(f"| {name} | {', '.join(failed) or 'NONE: a gap'} |")
    gaps = sum(not failed for failed in results)
    print(f"\n{len(cases)} checks removed, {gaps} without a failing test")
    return 1 if gaps else 0


if __name__ == "__main__":
    sys.exit(main())
