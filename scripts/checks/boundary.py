#!/usr/bin/env python3
"""Check that the files of this repository stand on their own: none is or names private material.

scripts/boundary.txt lists what is not part of this repository: private paths, private words and
allowed phrases. A private path covers a folder (ending in /) and what is in it, or one exact file.
A file under a private path fails, so private material added back is caught before it is
published. On each line of every other file, the manifest itself aside, with a backslash read as /
so a Windows path counts too, it fails:

- a private path where a path starts: at the line's start or after a character that is not part
  of a path, past any leading /, ./ or ../; a private file also by its bare name, as a relative
  link writes it, and only as a whole name;
- a Markdown link target, or any path with a ../ step, that resolves into a private path, from
  the file's folder or from the repository root, so x/../y/ is the folder y/, or that leaves the
  repository into a sibling folder and goes on into a private path there (../sibling/y/);
- a GitHub URL to a file or folder of any repository, in any link form, when any part of its path
  after the repository, from a / on, is a private path, so a ref with slashes or parentheses
  hides nothing;
- a dated name (YYYY-MM-DD-name), as studies and records are named, and a date next to "ruled",
  "ruling" or "decision";
- a private word, as a whole word in any case;
- a ruling ID, one of the letters DFGPQRT and a number, as decision records label rulings, alone
  (a # before it too) or in a run joined by /, whose later items may drop the letter, unless it
  follows a modifier key and + (Shift+F10) or sits inside an [allow] phrase on that line of that
  file, which is how a key name or sample data such as a quarter is let through. Other letters
  are left out because they collide with headings, SVG paths, model versions, paper sizes and
  PKCE.

Binary files are skipped. A pass says nothing about private content restated without a name.

YOURTERMS_PRIVATE_TREE may name a repository that keeps private material beside this one, and
otherwise `config/private-tree` of the per-machine folder may hold its path, so every check on such a
machine knows it; the paths and words of its scripts/boundary.txt then count as this manifest's, and
this manifest, otherwise skipped, fails on a line holding one of them that it does not list itself,
comments included. With such a tree, the messages of this branch's commits (`origin/main..HEAD`,
where the checkout has `origin/main`) are checked line by line too, because a commit message is
published with the branch. A message, like text on stdin, is checked for the manifests' paths and
words only: the dated-name, date and ruling-ID patterns are let through in a file only by its own
[allow] lines, which a message has none of, so there they would fail an ordinary function-key name.

  boundary.py           check the files of the tree (and with a private tree, the branch's commit messages)
  boundary.py --text    check the text on stdin instead, such as a pull request's title and body
"""

import importlib.util
import os
import posixpath
import re
import subprocess
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

_ID = r"[DFGPQRT][1-9]\d{0,2}[a-z]?"
ID = re.compile(rf"(?<![\w.$/\\-]){_ID}(?:/(?:{_ID}|[1-9]\d{{0,2}}[a-z]?))*(?![\w%/])")
KEY = re.compile(r"(?:Shift|Ctrl|Control|Alt|Option|Cmd|Command|Meta)\+$")
# A GitHub URL to a file or folder of a repository, with its whole path after the repository (the
# ref, which may hold slashes and parentheses, then the path inside the repository).
REPO_URL = re.compile(r"https?://(?:github\.com/[\w.-]+/[\w.-]+/(?:blob|tree|raw|blame|edit)"
                      r"|raw\.githubusercontent\.com/[\w.-]+/[\w.-]+)/([^\s<>\"'`#?]+)")
DATED_NAME = re.compile(r"(?<![\w-])\d{4}-\d{2}-\d{2}-[\w-]+")
DATE, RULED = r"\b\d{4}-\d{2}-\d{2}\b", r"\b(?:ruled|rulings?|decided|decisions?)\b"
RULED_DATE = re.compile(rf"{RULED}[^.;\n]{{0,30}}?{DATE}|{DATE}[^.;\n]{{0,30}}?{RULED}", re.I)

manifest = sync.boundary(ROOT)
# A repository that keeps private material beside this one names itself in YOURTERMS_PRIVATE_TREE, and
# its manifest's paths and words count here too, because this manifest cannot list them without
# naming them in public.
# This manifest is checked only for those names, comments included, since it lists its own.
own = {fields[0].casefold() for section in ("paths", "words") for fields in manifest.get(section, [])}
unlisted = []
PRIVATE_TREE_FILE = Path(os.environ.get("YOURTERMS_HOME") or "~/.yourterms").expanduser() / "config/private-tree"
private_tree = os.environ.get("YOURTERMS_PRIVATE_TREE") or (
    PRIVATE_TREE_FILE.read_text().strip() if PRIVATE_TREE_FILE.is_file() else "")
if private_tree:
    for section, lines in sync.boundary(Path(private_tree)).items():
        manifest.setdefault(section, []).extend(lines)
        if section in ("paths", "words"):
            unlisted += [fields[0].rstrip("/") for fields in lines if fields[0].casefold() not in own]
private = tuple(fields[0] for fields in manifest["paths"])
allow = {}
for p, phrase in manifest["allow"]:
    allow.setdefault(p, []).append(phrase)
files = sync.repo_files(ROOT)
# Literals first and context checked after, because a regex that opens with a lookbehind runs ten times slower.
WHOLE = r"(?![\w-]|\.\w)"  # a file name ends here, so docs/a.md is not a prefix of docs/a.mdx
PATHS = re.compile("|".join(
    [re.escape(p) + r"[\w./#-]*" for p in private if p.endswith("/")]
    + [re.escape(p) + WHOLE for p in private if not p.endswith("/")]
    + [re.escape(Path(p).name) + WHOLE for p in private if not p.endswith("/")]
))
# A Markdown link's target, inline or by reference, and any path-like text with a ../ step.
TARGETS = re.compile(r"\]\(\s*<?([^)\s>]+)|\]:\s*<?([^\s>]+)|([\w./-]*\.\./[\w./#-]*)")
WORDS = re.compile(r"(?<![\w-])(?:" + "|".join(re.escape(w[0]) for w in manifest["words"]) + r")(?![\w-])", re.I) \
    if manifest.get("words") else None


def path_starts(line, i):
    # Step back over the /, ./ and ../ that open a path, then a path starts at the line's start or
    # after a character that cannot be part of one, so src/x/ is not the folder x/.
    while i and line[i - 1] == "/":
        i -= 1
        while i and line[i - 1] == ".":
            i -= 1
    return i == 0 or not (line[i - 1].isalnum() or line[i - 1] in "_.-")


def in_phrase(phrase, line, start, end):
    i = line.find(phrase)
    while i != -1 and i <= start:
        if end <= i + len(phrase):
            return True
        i = line.find(phrase, i + 1)
    return False


def resolves_private(path, target):
    target = target.split("#")[0].split("?")[0]
    if not target or re.match(r"[a-zA-Z][\w+.-]*:", target):
        return False
    for base in ("", posixpath.dirname(path)):
        resolved = posixpath.normpath(posixpath.join(base, target.lstrip("/")))
        if resolved.startswith(".."):  # out of the repository: the path inside the sibling it enters
            resolved = "/".join(part for part in resolved.split("/") if part != "..").partition("/")[2]
        if resolved and (sync.under(resolved, private) or sync.under(resolved + "/", private)):
            return True
    return False


def citations(path, raw, patterns=True):
    line = raw.replace("\\", "/")
    spans, found = [], []
    for m in PATHS.finditer(line):
        if path_starts(line, m.start()):
            spans.append(m.span())
            found.append(m.group().rstrip("."))
    for m in TARGETS.finditer(line):
        i = m.lastindex
        if not any(s < m.end(i) and m.start(i) < e for s, e in spans) and resolves_private(path, m.group(i)):
            spans.append(m.span(i))
            found.append(m.group(i))
    for m in REPO_URL.finditer(line):
        parts = m.group(1).rstrip(".,;:)]").split("/")
        tails = ["/".join(parts[i:]) for i in range(1, len(parts))]
        if any(sync.under(tail, private) or sync.under(tail + "/", private) for tail in tails):
            spans.append(m.span())
            found.append(m.group())
    found += [m.group() for m in WORDS.finditer(raw)] if WORDS else []
    if not patterns:
        return found
    found += [m.group() for m in DATED_NAME.finditer(line) if not any(s <= m.start() < e for s, e in spans)]
    found += [m.group() for m in RULED_DATE.finditer(line)]
    for m in ID.finditer(raw):
        key = KEY.search(raw[: m.start()])
        allowed = any(in_phrase(phrase, raw, *m.span()) for phrase in allow.get(path, ()))
        if not (key or allowed):
            found.append(m.group())
    return found


def lines_of(label, text, patterns=True):
    return [f"{label}:{number}: cites private material: {match}"
            for number, line in enumerate(text.split("\n"), 1) for match in citations(label, line, patterns)]


problems = []
if "--text" in sys.argv[1:]:
    files = []
    problems += lines_of("-", sys.stdin.read(), patterns=False)
elif private_tree and subprocess.run(["git", "rev-parse", "-q", "--verify", "origin/main"], cwd=ROOT,
                                     env=sync.git_env(), capture_output=True).returncode == 0:
    # A checkout without origin/main, such as one CI made of a pinned commit, has no branch to publish.
    log = subprocess.run(["git", "log", "--format=%H%x00%B%x00", "origin/main..HEAD"], cwd=ROOT, env=sync.git_env(),
                         capture_output=True, text=True, check=True).stdout.split("\0")
    for commit, message in zip(log[0::2], log[1::2]):
        problems += lines_of(f"commit {commit.strip()[:12]}", message, patterns=False)
for path in files:
    if sync.under(path, private):
        problems.append(f"{path}: private material in this repository")
        continue
    data = (ROOT / path).read_bytes()
    if b"\0" in data:
        continue
    if path == sync.BOUNDARY:
        problems += [f"{path}:{number}: names private material: {name}"
                     for number, line in enumerate(data.decode(errors="replace").split("\n"), 1)
                     for name in unlisted if name.casefold() in line.casefold()]
        continue
    problems += lines_of(path, data.decode(errors="replace"))

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
