#!/usr/bin/env python3
"""Check that relative Markdown links resolve, and that a README links every doc beside it.

Covers every Markdown file, dated folders included, except saved web pages in a study's `sources/`
folder, in a folder scripts/boundary.txt marks `studies`, whose links point into the site they
came from. A target must be a non-ignored repository file or a folder holding one, because a fresh
clone has nothing else. A `#fragment` on a link to a Markdown file must match one of its headings
as GitHub slugs them; a pass says nothing about whether it is the right section, and fragments on
other targets are not checked. A link into a path the manifest lists fails as a broken link,
because boundary.py keeps those paths out of the tree. A member page, in help/, links only within
help/, because a release carries that folder on its own (docs/releasing.md#member-docs). The README
rule leaves out the dated folders: dated material is not kept as an index.
"""

import importlib.util
import re
import sys
from pathlib import Path
from urllib.parse import unquote

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

DATED = sync.private_paths(ROOT, "dated")
SAVED = sync.saved_pages(ROOT)
INLINE = re.compile(r"!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+[\"'][^)]*[\"'])?\s*\)")
REFERENCE = re.compile(r"^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
CODE_SPAN = re.compile(r"(`+).*?\1")
HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$")
problems = []
files = sync.repo_files(ROOT)
inventory = {*files, *(parent.as_posix() for f in files for parent in Path(f).parents)}
docs = [f for f in files if f.endswith(".md") and not SAVED.match(f)]
linked = set()  # (file, link target) pairs, both relative to the repository root
anchors = {}  # Markdown file -> its heading slugs


def lines_outside_fences(path):
    """Lines outside fenced code; as in CommonMark (and section_size.py), only a bare run of the opening
    fence's character, at least as long, closes it, so a ```` example may hold a ``` block."""
    fence = None  # the opening fence's run of ` or ~, while inside one
    for number, line in enumerate((ROOT / path).read_text(errors="replace").split("\n"), 1):
        m = FENCE.match(line)
        if fence is None:
            if m and not (m[1][0] == "`" and "`" in m[2]):  # a backtick fence's info string has no backtick
                fence = m[1]
            else:
                yield number, line
        elif m and m[1][0] == fence[0] and len(m[1]) >= len(fence) and not m[2].strip():
            fence = None


def slugs(path):
    """GitHub's heading anchors: rendered text, lower case, punctuation dropped, spaces as hyphens, repeats numbered."""
    if path not in anchors:
        anchors[path], seen = set(), {}
        for _, line in lines_outside_fences(path):
            if m := HEADING.match(line):
                text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", m.group(1))
                slug = re.sub(r"[^\w\- ]", "", re.sub(r"<[^>]+>|[`*]", "", text).lower()).replace(" ", "-")
                result = slug
                while result in seen:  # as GitHub does: the next free numbered form, every slug reserved
                    seen[slug] += 1
                    result = f"{slug}-{seen[slug]}"
                seen[result] = 0
                anchors[path].add(result)
    return anchors[path]


for path in docs:
    for number, line in lines_outside_fences(path):
        line = CODE_SPAN.sub("", line)
        targets = [m.group(1) for m in INLINE.finditer(line)] + [m.group(1) for m in REFERENCE.finditer(line)]
        for target in targets:
            target = target.strip("<>")
            if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
                continue
            target, _, fragment = unquote(target.split("?")[0]).partition("#")
            if not target:
                if fragment and fragment not in slugs(path):
                    problems.append(f"{path}:{number}: no heading for #{fragment}")
                continue
            base = ROOT if target.startswith("/") else (ROOT / path).parent
            resolved = (base / target.lstrip("/")).resolve()
            try:
                rel = resolved.relative_to(ROOT)
            except ValueError:
                problems.append(f"{path}:{number}: link leaves the repository: {target}")
                continue
            if path.startswith("help/") and rel.parts[:1] != ("help",):
                problems.append(f"{path}:{number}: a member page links outside help/, which a release carries alone: {target}")
            elif rel.as_posix() not in inventory:
                problems.append(f"{path}:{number}: broken link (missing or ignored target): {target}")
            elif fragment and rel.suffix == ".md" and fragment not in slugs(rel.as_posix()):
                problems.append(f"{path}:{number}: no heading for #{fragment} in {target}")
            linked.add((path, rel.as_posix()))

for path in docs:
    doc = Path(path)
    readme = doc.with_name("README.md").as_posix()
    index_rule = doc.name not in ("README.md", "AGENTS.md", "CLAUDE.md") and not sync.under(path, DATED)
    if index_rule and readme in docs and (readme, path) not in linked:
        problems.append(f"{readme}: no link to {doc.name}, which sits beside it")

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
