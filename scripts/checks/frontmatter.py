#!/usr/bin/env python3
"""Check the frontmatter of skills, subagent definitions and path-scoped rules in .agents/.

Formats: docs/harness-compatibility.md.
"""

import importlib.util
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).resolve().parents[1] / "sync-agents.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
ROOT = sync.ROOT

NAME = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
EXPLICIT_PHRASE = "use only when explicitly invoked"
problems = []


def load(path, allowed):
    """Parse frontmatter, flag unknown keys and plain values that strict YAML parsers misread."""
    text = (ROOT / path).read_text()
    try:
        fields, body = sync.parse_frontmatter(text)
    except ValueError as err:
        problems.append(f"{path}: {err}")
        return None, ""
    if fields is None:
        problems.append(f"{path}: missing frontmatter")
        return None, ""
    for key in sorted(set(fields) - allowed):
        problems.append(f"{path}: unexpected key `{key}` (allowed: {', '.join(sorted(allowed))})")
    raw, _ = sync.split_frontmatter(text)
    for line in raw.split("\n"):
        match = re.match(r"^[A-Za-z0-9_-]+:\s+(.+)$", line)
        if match:
            value = match.group(1)
            if value[0] not in "\"'[" and (": " in value or " #" in value or value[0] in "*&!%@`{|>"):
                problems.append(f"{path}: quote the value in `{line[:40]}...` so strict YAML parsers read it")
    return fields, body


def text_field(path, fields, key):
    value = fields.get(key)
    if not isinstance(value, str) or not value.strip():
        problems.append(f"{path}: `{key}` must be a non-empty single-line string")
        return ""
    return value


files = sync.repo_files(ROOT)

for path in [f for f in files if re.fullmatch(r"\.agents/skills/[^/]+/SKILL\.md", f)]:
    fields, _ = load(path, {"name", "description"})
    if fields is None:
        continue
    folder = path.split("/")[2]
    name = text_field(path, fields, "name")
    description = text_field(path, fields, "description")
    if name and (name != folder or not NAME.match(name) or len(name) > 64):
        problems.append(f"{path}: name must equal the folder name, use a-z, 0-9 and hyphens, max 64 chars")
    if len(description) > 1024:
        problems.append(f"{path}: description longer than 1024 characters")
    explicit = sync.explicit_only(ROOT / ".agents/skills" / folder)
    says_explicit = EXPLICIT_PHRASE in description.lower()
    if says_explicit and not explicit:
        problems.append(f"{path}: explicit-only skill needs {sync.CODEX_POLICY} with `allow_implicit_invocation: false`")
    if explicit and not says_explicit:
        problems.append(f"{path}: {sync.CODEX_POLICY} makes it explicit-only; the description must say \"Use only when explicitly invoked\"")

for path in [f for f in files if re.fullmatch(r"\.agents/agents/[^/]+\.md", f)]:
    fields, body = load(path, {"name", "description"})
    if fields is None:
        continue
    if text_field(path, fields, "name") not in ("", Path(path).stem):
        problems.append(f"{path}: name must equal the file name without .md")
    text_field(path, fields, "description")
    if not body.strip():
        problems.append(f"{path}: empty prompt body")

for path in [f for f in files if re.fullmatch(r"\.agents/rules/[^/]+\.md", f)]:
    fields, body = load(path, {"description", "paths"})
    if fields is None:
        continue
    text_field(path, fields, "description")
    paths = fields.get("paths")
    if not isinstance(paths, list) or not paths:
        problems.append(f"{path}: `paths` must be a non-empty list")
    if not body.strip():
        problems.append(f"{path}: empty rule body")

for problem in problems:
    print(problem)
sys.exit(1 if problems else 0)
