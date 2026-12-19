#!/usr/bin/env python3
"""Shows that every check in the release gate has a test: removes each check from a scratch copy of
release.py in turn, runs test_release.py against it, and prints which tests failed. A check whose
removal fails no test is a gap, and the script then exits 1.

  python3 scripts/release_mutations.py

A check is every `raise Refused(...)` in release.py, replaced by `pass`, and each change in
MUTATIONS below, for the checks that are not a raise: the filters GitHub applies for the gate, the
commit the key is read at, the signing namespace, and what collect and publish write. It takes a
few minutes, so `just test` does not run it; run it after changing release.py or its tests.
"""

from __future__ import annotations

import ast
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILES = ["release.py", "version.py", "test_release.py", "fixtures/gh.py"]
# Each: what it removes, and the replacements that remove it, each of text found once.
MUTATIONS = [
    ("full tier counted without its commit", [("full.yml/runs?head_sha={commit}&status=success", "full.yml/runs?status=success")]),
    ("full tier counted without its result", [("full.yml/runs?head_sha={commit}&status=success", "full.yml/runs?head_sha={commit}")]),
    ("build looked up without its event", [("runs?event=push&branch={tag}", "runs?branch={tag}")]),
    ("build looked up without its tag", [("&branch={tag}&head_sha", "&head_sha")]),
    ("build looked up without its commit", [("&head_sha={commit}&status=success&per_page=100", "&status=success&per_page=100")]),
    ("build looked up without its result", [("&status=success&per_page=100", "&per_page=100")]),
    ("release key read at the tag, not the commit", [("release-key.json?ref={commit}", "release-key.json?ref={tag}")]),
    ("another signing namespace", [('NAMESPACE = "yourterms-release"', 'NAMESPACE = "yourterms-release-v2"')]),
    ("collect writes no list", [('(out / "SHA256SUMS").write_bytes("".join(lines).encode())', "pass")]),
    ("sign signs a list it did not read", [('        read_sums(folder / "SHA256SUMS", version)\n        print(', "        print(")]),
    (
        "the draft compared by names only",
        [
            ('f"{name} sha256:{sha256(folder / name)}"', 'f"{name}"'),
            ("f\"{asset.get('name')} {asset.get('digest')}\"", "f\"{asset.get('name')}\""),
        ],
    ),
    ("publish names no release it published", [('output.write(f"release={release}\\n")', "pass")]),
    ("sign dispatches another tag object", [('"tag-object": tag_object', '"tag-object": "3" * 40')]),
]


def raises(source: str) -> list[tuple[str, int, int]]:
    """Each `raise Refused(...)`: a name for it, and its first and last line."""
    found = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call) and getattr(node.exc.func, "id", "") == "Refused":
            message = ast.get_source_segment(source, node.exc.args[0]) if node.exc.args else ""
            found.append((f"line {node.lineno}: raise Refused({message[:60]})", node.lineno, node.end_lineno))
    return sorted(found, key=lambda item: item[1])


def without_raise(source: str, first: int, last: int) -> str:
    lines = source.split("\n")
    indent = re.match(r"\s*", lines[first - 1])[0]
    return "\n".join([*lines[: first - 1], f"{indent}pass", *lines[last:]])


def replaced(source: str, changes: list[tuple[str, str]]) -> str:
    for old, new in changes:
        if source.count(old) != 1:
            raise SystemExit(f"release_mutations: {old!r} is not in release.py exactly once; update MUTATIONS")
        source = source.replace(old, new)
    return source


def failing_tests(mutated: str) -> list[str]:
    with tempfile.TemporaryDirectory() as scratch:
        for file in FILES:
            (Path(scratch) / file).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(HERE / file, Path(scratch) / file)
        (Path(scratch) / "release.py").write_text(mutated)
        run = subprocess.run([sys.executable, "-m", "unittest", "test_release"], cwd=scratch, capture_output=True, text=True)
    # "FAIL: test_refuses (test_release.Sign.test_refuses) [case]" names Sign.test_refuses.
    failed = re.findall(r"^(?:FAIL|ERROR): \S+ \(test_release\.(\w+\.\w+)\)", run.stderr, re.MULTILINE)
    return sorted(set(failed))


def main() -> int:
    source = (HERE / "release.py").read_text()
    if failing_tests(source):
        print("release_mutations: test_release.py fails on release.py as it is; fix that first", file=sys.stderr)
        return 1
    cases = [(name, without_raise(source, first, last)) for name, first, last in raises(source)]
    cases += [(name, replaced(source, changes)) for name, changes in MUTATIONS]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda case: failing_tests(case[1]), cases))
    print("| Check removed | Failing tests |\n|---|---|")
    for (name, _), failed in zip(cases, results):
        print(f"| {name} | {', '.join(failed) or 'NONE: a gap'} |")
    gaps = sum(not failed for failed in results)
    print(f"\n{len(cases)} checks removed, {gaps} without a failing test")
    return 1 if gaps else 0


if __name__ == "__main__":
    sys.exit(main())
