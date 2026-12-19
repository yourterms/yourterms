#!/usr/bin/env python3
"""Generate each harness's native agent files from the canonical `.agents/` folder, and the
settings that load the developer's personal notes.

Why and what per harness: docs/harness-compatibility.md.

  python3 scripts/sync-agents.py            write generated files, CLAUDE.md shims and the root index
  python3 scripts/sync-agents.py --check    report drift in generated files and the index without writing (exit 1);
                                            checks/agents_pairs.py reports missing or wrong shims
  python3 scripts/sync-agents.py --quiet    only report problems and tracked-file changes (git hooks)
  --tracked-only                            only the tracked files (shims written, index), as in CI checkouts

Exit codes: 0 ok, 1 drift or problems, 2 environment error.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

# The repository these scripts belong to, and the one they read and write: this one, or the one
# YOURTERMS_TREE names, so another repository can run these shared scripts on its own files.
HERE = Path(__file__).resolve().parent.parent
ROOT = Path(os.environ.get("YOURTERMS_TREE") or HERE).resolve()

# Generated locations this script owns; anything in them without a source is removed.
OWNED_DIRS = (".claude/skills", ".claude/agents", ".claude/rules", ".codex/agents", ".codex/skills", ".opencode/agents")
CLAUDE_SETTINGS = ".claude/settings.json"
SHIM = "@AGENTS.md\n"
INDEX_BEGIN = "<!-- BEGIN GENERATED INDEX -->"
INDEX_END = "<!-- END GENERATED INDEX -->"
# The shared rules: the part of this root AGENTS.md between these markers, which a tree that uses
# this repository's conventions gets between the same markers in its own root AGENTS.md, because a
# harness loads only that tree's own root file.
SHARED_BEGIN = "<!-- BEGIN SHARED RULES -->"
SHARED_END = "<!-- END SHARED RULES -->"
# Such a tree lists here every repository it works on, this checkout among them, one per line:
# `<name> <folder beside the tree's main checkout> <commit its CI checks against>`. Its setup links
# each as `.<name>`; the sync brings their agents and skills to the tree and lists their rules and
# skills in its index.
LINKED = ".agents/repos.txt"
CODEX_POLICY = "agents/openai.yaml"

# The developer's personal notes, in the per-machine folder (`$YOURTERMS_HOME`, default `~/.yourterms`):
# the path both the hook below and opencode's `instructions` load.
NOTES = "config/AGENTS.local.md"
# Claude Code and Codex run this at session and subagent start; it prints the notes as the
# JSON both read as added context, or nothing when the file is missing. It finds the file when it
# runs, so the command is the same on every machine: Codex trusts a hook by a hash of its definition
# (event, command, status message and its other settings), so changing any of them costs every
# developer a new trust; reformatting the file does not.
NOTES_HOOK = (
    "python3 -c 'import json,os,pathlib,sys; e=json.load(sys.stdin)[\"hook_event_name\"]; "
    f"f=pathlib.Path(os.environ.get(\"YOURTERMS_HOME\") or \"~/.yourterms\").expanduser()/\"{NOTES}\"; "
    "f.is_file() and print(json.dumps({\"hookSpecificOutput\":{\"hookEventName\":e,\"additionalContext\":"
    f"\"Personal notes, {NOTES} of the per-machine folder that the root AGENTS.md names:"
    "\\n\\n\"+f.read_text()}}))'"
)
# Names the hook in Codex's `/hooks` review (otherwise "Unnamed hook") and in Claude Code's spinner;
# it is part of what Codex trusts.
NOTES_TITLE = f"YourTerms: load your machine notes ({NOTES})"
# Claude Code passes on at most 10,000 characters of hook text and Codex about 2,500 tokens.
NOTES_LIMIT = 8000


# --- small helpers shared with scripts/checks/ -------------------------------------------

# Git sets these for a hook, and they override `git -C` and the working folder, so a script run
# from a hook would act on the hook's repository and index instead of the checkout it names.
GIT_LOCATION = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_CEILING_DIRECTORIES",
)


def git_env(**extra: str) -> dict[str, str]:
    """This environment without git's location variables, for every git or `just` command a
    script or test starts on a checkout it names, plus `extra`."""
    return {**{k: v for k, v in os.environ.items() if k not in GIT_LOCATION}, **extra}


def repo_files(root: Path = ROOT) -> list[str]:
    """Tracked plus untracked, non-ignored files that exist, as sorted repo-relative paths."""
    out = subprocess.run(
        ["git", "ls-files", "-co", "--exclude-standard", "-z"],
        cwd=root,
        env=git_env(),
        capture_output=True,
        check=True,
    ).stdout.decode()
    return sorted(p for p in set(out.split("\0")) if p and (root / p).is_file())


BOUNDARY = "scripts/boundary.txt"


def boundary(root: Path = ROOT) -> dict[str, list[list[str]]]:
    """The manifest of private material, by section: each line split into its fields, comments and
    blank lines dropped. Lines before the first `[section]` header are under "paths"."""
    sections, name = {"paths": []}, "paths"
    for raw in (root / BOUNDARY).read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("["):
            name = line[1 : line.index("]")]
            sections[name] = []
        else:
            sections[name].append(line.split(None, 1) if name == "allow" else line.split())
    return sections


def private_paths(root: Path = ROOT, mark: str | None = None) -> tuple[str, ...]:
    """The private paths of the manifest (a folder ends in /), or only those with `mark`."""
    return tuple(fields[0] for fields in boundary(root)["paths"] if mark is None or mark in fields[1:])


def explicit_only(skill: Path) -> bool:
    """Whether the skill folder's Codex policy keeps the skill from loading unless invoked by name."""
    policy = skill / CODEX_POLICY
    return policy.is_file() and bool(re.search(r"allow_implicit_invocation:\s*false", policy.read_text()))


def under(path: str, paths: tuple[str, ...]) -> bool:
    """Whether `path` is one of `paths` or inside one of them that is a folder (ends in /), so
    `docs/a.md` never covers `docs/a.mdx`."""
    return any(path == p or (p.endswith("/") and path.startswith(p)) for p in paths)


def saved_pages(root: Path = ROOT) -> re.Pattern:
    """Matches saved third-party web pages: the files in a study's `sources/` folder, a study being
    a folder right inside one the manifest marks `studies`."""
    folders = "|".join(re.escape(p) for p in private_paths(root, "studies"))
    return re.compile(f"^(?:{folders})[^/]+/sources/" if folders else "(?!)")


# One item of a flow list: a double- or single-quoted scalar, or plain text up to the next comma.
_LIST_ITEM = re.compile(r'\s*("(?:[^"\\]|\\.)*"|\'(?:[^\']|\'\')*\'|[^,]*?)\s*(?:,|$)')


def _split_list(inner: str) -> list[str]:
    """Split the inside of `[a, "b, c"]`; commas inside quotes stay part of the item."""
    items, pos = [], 0
    while pos < len(inner):
        match = _LIST_ITEM.match(inner, pos)
        if not match or match.end() == pos:
            raise ValueError(f"cannot parse list {inner!r}")
        if match.group(1):
            items.append(_unquote(match.group(1)))
        pos = match.end()
    return items


def _unquote(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] == '"':
        return json.loads(value)
    if len(value) >= 2 and value[0] == value[-1] == "'":
        return value[1:-1].replace("''", "'")
    return value


def split_frontmatter(text: str) -> tuple[str | None, str]:
    """Return (frontmatter text without fences, body). Frontmatter is None if absent."""
    if not text.startswith("---\n"):
        return None, text
    end = text.find("\n---\n", 3)
    if end == -1:
        if text.endswith("\n---"):
            return text[4:-4], ""
        return None, text
    return text[4:end], text[end + 5 :]


def parse_frontmatter(text: str) -> tuple[dict[str, str | list[str]] | None, str]:
    """Parse the small YAML subset used here: `key: value`, `key: [a, b]` and `key:` + `  - item`.

    Raises ValueError on anything else, so checks can report it.
    """
    raw, body = split_frontmatter(text)
    if raw is None:
        return None, body
    fields: dict[str, str | list[str]] = {}
    key = None
    for line in raw.split("\n"):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.match(r"^([A-Za-z0-9_-]+):(?:\s+(.*))?$", line)
        if match:
            key, value = match.group(1), (match.group(2) or "").strip()
            if key in fields:
                raise ValueError(f"duplicate key {key!r}")
            if value == "":
                fields[key] = []
            elif value.startswith("[") and value.endswith("]"):
                fields[key] = _split_list(value[1:-1])
            elif value[0] in "|>":
                raise ValueError(f"block scalar for {key!r} is not supported; use one line")
            else:
                fields[key] = _unquote(value)
        elif line.startswith((" ", "\t")) and line.strip().startswith("- ") and isinstance(fields.get(key), list):
            fields[key].append(_unquote(line.strip()[2:].strip()))
        else:
            raise ValueError(f"cannot parse frontmatter line {line!r}")
    return fields, body


def frontmatter(pairs: list[tuple[str, str | list[str]]]) -> str:
    lines = ["---"]
    for key, value in pairs:
        if isinstance(value, list):
            lines.append(f"{key}:")
            lines.extend(f"  - {json.dumps(v, ensure_ascii=False)}" for v in value)
        else:
            lines.append(f"{key}: {value}")
    lines.append("---")
    return "\n".join(lines) + "\n"


def q(value: str) -> str:
    """Quote a scalar so every YAML and TOML parser reads it the same way."""
    return json.dumps(value, ensure_ascii=False)


# --- generation -------------------------------------------------------------------------


def toml_multiline(text: str) -> str:
    if "'''" not in text and not text.endswith("'"):
        return "'''\n" + text + "'''"
    return q(text)


def codex_agent(name: str, description: str, body: str, source: str) -> str:
    out = (
        f"# Generated from {source} by scripts/sync-agents.py; edit the source.\n"
        f"name = {q(name)}\n"
        f"description = {q(description)}\n"
        f"developer_instructions = {toml_multiline(body.lstrip(chr(10)))}\n"
    )
    parsed = tomllib.loads(out)  # fail loudly rather than write a file Codex cannot read
    assert parsed["developer_instructions"] == body.lstrip("\n")
    return out


def notes_hooks() -> dict:
    """The `hooks` setting that loads the personal notes, the same in Claude Code and Codex."""
    hook = [{"hooks": [{"type": "command", "command": NOTES_HOOK, "statusMessage": NOTES_TITLE}]}]
    return {"SessionStart": hook, "SubagentStart": hook}


def claude_settings() -> str:
    # Memory off (everything to remember lives in tracked files), no AI attribution in commits or
    # pull requests, and the personal notes loaded.
    settings = {"autoMemoryEnabled": False, "attribution": {"commit": "", "pr": ""}, "hooks": notes_hooks()}
    return json.dumps(settings, indent=2) + "\n"


def opencode_config() -> str:
    # opencode has no shell hooks but reads `instructions` paths when it starts, expanding `~/` and
    # `{env:…}` and skipping missing files. It has no fallback for an unset variable, so both
    # places are listed: unset, the second becomes `/config/…`. The file is the same whatever the
    # environment, so it never names a folder from an earlier sync. opencode adds the `$schema`
    # line when it is missing, which the next check would call drift.
    notes = [f"~/.yourterms/{NOTES}", f"{{env:YOURTERMS_HOME}}/{NOTES}"]
    return json.dumps({"$schema": "https://opencode.ai/config.json", "instructions": notes}, indent=2) + "\n"


def notes_warning() -> str | None:
    """A warning when the personal notes are longer than every harness passes on whole."""
    notes = Path(os.environ.get("YOURTERMS_HOME") or "~/.yourterms").expanduser() / NOTES
    size = notes.stat().st_size if notes.is_file() else 0  # bytes, at least the characters; never read
    if size > NOTES_LIMIT:
        return (f"{NOTES} in the per-machine folder has {size} bytes; harnesses pass on only a "
                f"preview of a longer hook text, so keep it under {NOTES_LIMIT}")
    return None


# A Markdown link to a file: not to a URL and not to a heading of the same file.
FILE_LINK = re.compile(r"\[([^\]]+)\]\((?![a-z]+:|#)([^)\s]+)\)")
# What the sync reads from a repository: its AGENTS.md files, agent definitions, rules and skills.
SOURCE = re.compile(r"(?:.+/)?AGENTS\.md|\.agents/(?:agents|rules)/[^/]+\.md|\.agents/skills/[^/]+/.+")
RULE = re.compile(r"\.agents/rules/[^/]+\.md")
AGENT = re.compile(r"\.agents/agents/[^/]+\.md")
SKILL = re.compile(r"\.agents/skills/([^/]+)/SKILL\.md")


def git_in(base: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=base, env=git_env(), capture_output=True, check=True).stdout.decode()


def repo_sources(base: Path, commit: str | None = None) -> list[str]:
    """A repository's tracked AGENTS.md files, agent definitions, rules and skills, as tracked now or
    at `commit`, so an ignored personal file there is never read."""
    out = git_in(base, "ls-tree", "-r", "-z", "--name-only", commit) if commit else git_in(base, "ls-files", "-z")
    return sorted(p for p in out.split("\0") if SOURCE.fullmatch(p))


def text_at(base: Path, path: str, commit: str | None = None) -> str:
    """A file of a repository, as it is now or at `commit`."""
    return git_in(base, "show", f"{commit}:{path}") if commit else (base / path).read_text()


def linked(root: Path) -> list[tuple[str, Path, str]]:
    """The repositories a tree lists in LINKED, as (name, its checkout through the link `.<name>`,
    the commit it pins). None for this repository, which works on no other."""
    if ROOT == HERE or not (root / LINKED).is_file():
        return []
    lines = [line.split() for line in (root / LINKED).read_text().splitlines()]
    return [(name, (root / f".{name}").resolve(), commit) for name, _, commit in
            (fields for fields in lines if fields and not fields[0].startswith("#"))]


def linked_from(base: Path, body: str, path: str) -> str:
    """A file of another repository, copied into this tree: links to that repository's files become
    absolute paths there, in angle brackets so a space in the path keeps the link, because they
    must resolve from the untracked copies the sync writes here."""

    def absolute(m: re.Match) -> str:
        target, _, fragment = m.group(2).partition("#")
        resolved = ((base / path).parent / target).resolve().as_posix()
        return f"[{m.group(1)}](<{resolved}{'#' + fragment if fragment else ''}>)"

    return FILE_LINK.sub(absolute, body)


def shared_rules(text: str) -> str | None:
    """The part of this repository's root AGENTS.md between its shared-rules markers, for a tree that
    uses its conventions: headings one level down and links to its files as plain paths, because
    the block is tracked there and those files are only here. None when a marker is missing."""
    start, end = text.find(SHARED_BEGIN), text.find(SHARED_END)
    if start == -1 or end < start:
        return None
    body = re.sub(r"^(#+) ", r"#\1 ", text[start + len(SHARED_BEGIN) : end].strip("\n"), flags=re.M)

    def unlink(m: re.Match) -> str:
        label, target = m.group(1), m.group(2)
        return f"`{target}`" if label.strip("`") == target else f"{label} (`{target}`)"

    note = "<!-- Written by `just sync` from the root AGENTS.md of the repository whose conventions this one uses; do not edit by hand. -->"
    return f"{SHARED_BEGIN}\n{note}\n\n{FILE_LINK.sub(unlink, body)}\n{SHARED_END}"


def build(root: Path, files: list[str]) -> tuple[dict[str, str | bytes], list[str]]:
    """Return {generated path: content} and a list of problems."""
    problems: list[str] = []
    outputs: dict[str, str | bytes] = {
        CLAUDE_SETTINGS: claude_settings(),
        ".codex/hooks.json": json.dumps({"hooks": notes_hooks()}, indent=2) + "\n",
        ".opencode/opencode.json": opencode_config(),
    }
    # This tree, then each repository it links, read from the checkout the link names: its agents
    # and skills reach this tree's sessions under their own names.
    repos = [(root, files)]
    if ROOT != HERE and HERE not in [path for _, path, _ in linked(root)]:
        problems.append(f"{LINKED}: lists no checkout of {HERE}, whose conventions this tree uses, so none of "
                        "its agents or skills reach it")
    for name, path, _ in linked(root):
        if path.is_dir():
            repos.append((path, repo_sources(path)))
        else:
            problems.append(f"{LINKED}: `.{name}` does not lead to a checkout; run `just setup`")
    # Rules: this tree's, and in another tree also this repository's, whose conventions it uses.
    rules = [(root, f) for f in files if RULE.fullmatch(f)]
    rules += [(HERE, f) for f in repo_sources(HERE) if RULE.fullmatch(f)] if ROOT != HERE else []

    def load(base: Path, path: str):
        try:
            fields, body = parse_frontmatter((base / path).read_text())
        except ValueError as err:
            problems.append(f"{path}: {err}")
            return None, ""
        if fields is None:
            problems.append(f"{path}: missing frontmatter")
        return fields, linked_from(base, body, path) if base != root else body

    # Rules: Claude Code reads `paths:` natively; the root index lists them for every harness.
    for base, path in rules:
        fields, body = load(base, path)
        if fields is None:
            continue
        paths = fields.get("paths")
        if not isinstance(paths, list) or not paths:
            problems.append(f"{path}: needs a non-empty `paths:` list")
            continue
        out = ".claude/rules/" + Path(path).name
        if out in outputs:
            problems.append(f"{path}: the shared conventions already have a rule of this name")
        outputs[out] = frontmatter([("paths", paths)]) + body

    # Skills: Codex and opencode read the tree's .agents/skills natively; Claude Code needs a copy.
    # A linked repository's skills are not in this tree's .agents/skills, so they also go whole to
    # .codex/skills, which Codex loads as project skills; opencode reads the .claude/skills copy.
    for base, paths in repos:
        for name in sorted(m[1] for m in map(SKILL.fullmatch, paths) if m):
            prefix = f".agents/skills/{name}/"
            if f".claude/skills/{name}/SKILL.md" in outputs:
                problems.append(f"{prefix}SKILL.md: the shared conventions already have a skill of this name")
                continue
            explicit = explicit_only(base / prefix)
            for path in [p for p in paths if p.startswith(prefix)]:
                rel, data = path[len(prefix) :], (base / path).read_bytes()
                if base != root:
                    if rel.endswith(".md"):
                        data = linked_from(base, data.decode(), path).encode()
                    outputs[f".codex/skills/{name}/{rel}"] = data
                if rel == CODEX_POLICY:
                    continue
                if rel == "SKILL.md" and explicit:
                    raw, body = split_frontmatter(data.decode())
                    if raw is None:
                        problems.append(f"{path}: missing frontmatter")
                        continue
                    data = f"---\n{raw}\ndisable-model-invocation: true\n---\n{body}".encode()
                outputs[f".claude/skills/{name}/{rel}"] = data

    # Agents: one canonical prompt, three native formats. No model or effort here: the
    # dispatcher states them at every dispatch (docs/models.md).
    for base, path in [(base, p) for base, paths in repos for p in paths if AGENT.fullmatch(p)]:
        fields, body = load(base, path)
        if fields is None:
            continue
        name, description = fields.get("name"), fields.get("description")
        if not isinstance(name, str) or not isinstance(description, str):
            problems.append(f"{path}: needs `name` and `description`")
            continue
        stem = Path(path).stem
        if f".claude/agents/{stem}.md" in outputs:
            problems.append(f"{path}: the shared conventions already have an agent of this name")
        outputs[f".claude/agents/{stem}.md"] = frontmatter([("name", q(name)), ("description", q(description))]) + body
        outputs[f".codex/agents/{stem}.toml"] = codex_agent(name, description, body, path)
        outputs[f".opencode/agents/{stem}.md"] = frontmatter([("description", q(description)), ("mode", "subagent")]) + body

    return outputs, problems


def index_entries(root: Path, files: list[str]) -> list[tuple[str | None, str, str, str | list[str]]]:
    """What the root index lists, as (repository, kind, file to read, scope): the repository is a
    linked one's name, or None for this tree; the kind is "folder" (an AGENTS.md, scoped to its
    folder), "rule" (scoped to its `paths:` globs) or "skill" (scoped to its description; explicit-only
    skills are left out). A file to
    read is named from the root of a worktree of its repository, except a linked repository's skill,
    whose copy is here. This tree's files are read as they are, the rules this tree shares and every
    linked repository's files at the commit the tree pins, so a commit here never picks up a change
    its CI does not have yet. A script can match a path or a request against this same list."""
    pins = {path: commit for _, path, commit in linked(root)}
    entries: list[tuple[str | None, str, str, str | list[str]]] = []

    def text(base: Path, path: str) -> str:
        return (base / path).read_text() if base == root else text_at(base, path, pins.get(base))

    def fields(base: Path, path: str) -> dict:
        try:
            return parse_frontmatter(text(base, path))[0] or {}
        except ValueError:
            return {}

    def rules(base: Path, paths: list[str], repo: str | None, shown) -> None:
        for path in filter(RULE.fullmatch, paths):
            globs = fields(base, path).get("paths")
            if isinstance(globs, list) and globs:
                entries.append((repo, "rule", shown(path), globs))

    repos = [(None, root, files)] + [(name, path, repo_sources(path, commit)) for name, path, commit in linked(root)]
    for repo, base, paths in repos:
        entries += [(repo, "folder", p, p[: -len("AGENTS.md")]) for p in paths if p.endswith("/AGENTS.md")]
        rules(base, paths, repo, lambda p: p)
        if base == root and ROOT != HERE:
            # The rules this tree shares, read in their generated copies, which every synced checkout has.
            rules(HERE, repo_sources(HERE, pins.get(HERE)), None, lambda p: ".claude/rules/" + Path(p).name)
    # An explicit-only skill stays out, because a skill the model sees listed is one it may start.
    for repo, base, paths in repos:
        for path, m in [(p, SKILL.fullmatch(p)) for p in paths]:
            policy = path.replace("SKILL.md", CODEX_POLICY)
            if not m or policy in paths and re.search(r"allow_implicit_invocation:\s*false", text(base, policy)):
                continue
            description = fields(base, path).get("description")
            if isinstance(description, str):
                entries.append((repo, "skill", path if repo is None else f".claude/skills/{m[1]}/SKILL.md", description))
    return entries


def build_index(root: Path, files: list[str]) -> str:
    lines = [
        INDEX_BEGIN,
        "<!-- Written by `just sync` from the files listed; do not edit by hand. -->",
    ]
    for repo, kind, path, scope in index_entries(root, files):
        read = f"In a `{repo}` worktree, read its `{path}`" if repo else f"Read `{path}`"
        if kind == "folder":
            lines.append(f"- {read} before changing files in `{scope}`.")
        elif kind == "rule":
            lines.append(f"- {read} before changing files matching {', '.join(f'`{p}`' for p in scope)}.")
        else:
            of = f" of `{repo}`" if repo else ""
            lines.append(f"- Use the `{Path(path).parent.name}` skill{of} (`{path}`) for a request it fits: {scope}")
    lines.append(INDEX_END)
    return "\n".join(lines)


def tracked_updates(root: Path, files: list[str]) -> tuple[dict[str, str], list[str]]:
    """Root index and CLAUDE.md shims: tracked files the sync keeps current."""
    updates: dict[str, str] = {}
    problems: list[str] = []
    links = linked(root)
    for name, path, commit in links:
        if not path.is_dir() or subprocess.run(["git", "cat-file", "-e", f"{commit}^{{commit}}"], cwd=path,
                                               env=git_env(), capture_output=True).returncode:
            problems.append(f"{LINKED}: {name} commit {commit} is not in `.{name}`; pull that checkout's main, "
                            "then run `just sync`")
    agents_md = root / "AGENTS.md"
    if problems:
        pass  # the index and the shared rules need every pinned commit
    elif agents_md.is_file():
        text = agents_md.read_text()
        start, end = text.find(INDEX_BEGIN), text.find(INDEX_END)
        if start == -1 or end < start:
            problems.append(f"AGENTS.md: missing {INDEX_BEGIN} ... {INDEX_END} block")
        else:
            text = text[:start] + build_index(root, files) + text[end + len(INDEX_END) :]
            if ROOT != HERE:
                start, end = text.find(SHARED_BEGIN), text.find(SHARED_END)
                pin = next((commit for _, path, commit in links if path == HERE), None)
                shared = shared_rules(text_at(HERE, "AGENTS.md", pin))
                if start == -1 or end < start:
                    problems.append(f"AGENTS.md: missing {SHARED_BEGIN} ... {SHARED_END} block")
                elif shared is None:
                    problems.append(f"{HERE / 'AGENTS.md'}: missing {SHARED_BEGIN} ... {SHARED_END} around its "
                                    "shared rules, so they cannot be copied")
                else:
                    text = text[:start] + shared + text[end + len(SHARED_END) :]
            updates["AGENTS.md"] = text
    else:
        problems.append("AGENTS.md: missing at the repository root")

    for path in files:
        if Path(path).name != "AGENTS.md":
            continue
        folder = path[: -len("AGENTS.md")]
        # Writes a missing shim; checks/agents_pairs.py reports a missing or wrong one.
        if not (root / folder / "CLAUDE.md").exists():
            updates[folder + "CLAUDE.md"] = SHIM
    return updates, problems


def owned_existing(root: Path) -> set[str]:
    found = set()
    for d in OWNED_DIRS:
        base = root / d
        if base.is_dir():
            found.update(p.relative_to(root).as_posix() for p in base.rglob("*") if p.is_file() or p.is_symlink())
    return found


def current(root: Path, path: str) -> bytes | None:
    p = root / path
    return p.read_bytes() if p.is_file() else None


def write_atomically(target: Path, data: bytes) -> None:
    """Write through a temporary file and a rename, so a harness never reads a half-written file.
    A replaced file keeps its mode and a new one gets 0644."""
    target.parent.mkdir(parents=True, exist_ok=True)
    mode = target.stat().st_mode & 0o7777 if target.exists() else 0o644
    handle, tmp = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
    try:
        with os.fdopen(handle, "wb") as out:
            out.write(data)
        os.chmod(tmp, mode)
        os.replace(tmp, target)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="report drift in generated files and the root index without writing")
    parser.add_argument("--quiet", action="store_true", help="only report problems and tracked-file changes")
    parser.add_argument("--tracked-only", action="store_true",
                        help="only shims (written, not checked) and the root index; the ignored harness folders are absent in CI")
    args = parser.parse_args()

    try:
        files = repo_files(ROOT)
    except (OSError, subprocess.CalledProcessError) as err:
        print(f"sync-agents: cannot list repository files with git: {err}", file=sys.stderr)
        return 2

    generated, problems = build(ROOT, files)
    if args.tracked_only:
        generated = {}
    tracked, tracked_problems = tracked_updates(ROOT, files)
    problems += tracked_problems
    wanted = {**generated, **tracked}
    orphans = [] if args.tracked_only else sorted(owned_existing(ROOT) - set(generated))

    changes = []
    for path, content in sorted(wanted.items()):
        data = content.encode() if isinstance(content, str) else content
        if args.check and data == SHIM.encode():
            continue  # a missing shim is checks/agents_pairs.py's to report
        if current(ROOT, path) != data:
            changes.append(path)
            if not args.check:
                write_atomically(ROOT / path, data)

    if not args.check:
        for path in orphans:
            (ROOT / path).unlink()
        for d in OWNED_DIRS:  # prune empty folders left behind
            base = ROOT / d
            if base.is_dir():
                for sub in sorted((p for p in base.rglob("*") if p.is_dir()), reverse=True):
                    if not any(sub.iterdir()):
                        sub.rmdir()

    verb_change, verb_orphan = ("out of date", "orphaned") if args.check else ("updated", "removed")
    for path in changes:
        if not args.quiet or path in tracked:
            print(f"sync-agents: {verb_change}: {path}")
    if not args.quiet:
        for path in orphans:
            print(f"sync-agents: {verb_orphan}: {path}")
    for problem in problems:
        print(f"sync-agents: problem: {problem}", file=sys.stderr)
    if warning := notes_warning():
        print(f"sync-agents: warning: {warning}", file=sys.stderr)

    if args.check and (changes or orphans):
        print("sync-agents: run `just sync` to update generated files.", file=sys.stderr)
        return 1
    if problems:
        return 1
    if not args.quiet and not args.check and not changes and not orphans:
        print("sync-agents: everything current.")
    elif args.check and not args.quiet:
        print("sync-agents: generated files and index are current.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
