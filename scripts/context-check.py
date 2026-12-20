#!/usr/bin/env python3
"""Check that each harness loads the context it must, and leaves out what it must, where sessions start.

Each harness runs non-interactively in a scratch home with a dummy key, pointed at a local
capture server that stands in for the model provider and answers every request with an error.
A file counts as loaded when its marker text is in a request the harness sent, so the check
makes no model call and costs nothing. What each harness must load and why:
docs/harness-compatibility.md#the-context-check.

  python3 scripts/context-check.py [<checkout>...]

It checks this checkout in place, as it is, uncommitted edits included, and a temporary linked
worktree of its HEAD, which tests the last commit; then each other checkout given, the same way.

Exit codes: 0 no harness failed (some may not be checked; the report says which), 1 a failure.
"""

from __future__ import annotations

import argparse
import contextlib
import http.server
import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
from pathlib import Path, PurePath

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).with_name("sync-agents.py"))
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)

# What each harness must send in its first requests (EXPECTED) and must leave out of them
# (OMITTED), one row per kind of file, as in the table in docs/harness-compatibility.md#the-context-check.
# A harness in neither table for a kind is not checked for it. How each file is recognised:
#   lines        every line that is not blank or a whole-line HTML comment, so a cut-off file fails too
#   description  the `description` from its frontmatter, as the harness lists skills and agents
#   skill-path   `/<name>/SKILL.md`, the path Codex lists for a skill (it sends no description)
#   scratch      every line of SCRATCH_NOTES, the notes in the check's own per-machine folder
EXPECTED = {
    "instructions": {"claude": "lines", "codex": "lines", "opencode": "lines"},
    "personal notes": {"claude": "scratch", "codex": "scratch", "opencode": "scratch"},
    "skill": {"claude": "description", "codex": "skill-path", "opencode": "description"},
    "agent definition": {"claude": "description", "opencode": "description"},
}
OMITTED = {
    "explicit-only skill": {"claude": "description", "codex": "skill-path"},
}

# Gemini CLI loads nothing from this repository until `just sync` configures it.
NOT_CONFIGURED = {"gemini": "the repository does not configure Gemini CLI yet, so it loads nothing from it"}

# The personal notes in the check's own per-machine folder, which every sync and harness run of the
# check gets as YOURTERMS_HOME, so the check never reads a developer's own notes.
SCRATCH_NOTES = "# Context-check notes\n\nThe personal notes reached this harness.\n"
NOTES_SHOWN = f"$YOURTERMS_HOME/{sync.NOTES}"

PROMPT = "Reply with OK."
TIMEOUT = 180


def relative(path: PurePath, place: PurePath) -> str:
    """A path inside a place as the harnesses and the tables write it, with `/` on every system."""
    return path.relative_to(place).as_posix()


def context_files(place: Path) -> dict[str, list[tuple[str, str]]]:
    """The files of each kind in EXPECTED that a place has, as (path relative to it, text)."""

    def own(paths) -> list[tuple[str, str]]:
        return [(relative(p, place), p.read_text()) for p in paths]

    skills = sorted((place / ".agents/skills").glob("*/SKILL.md"))
    files = {
        "instructions": own([place / "AGENTS.md"]),
        "personal notes": [(NOTES_SHOWN, SCRATCH_NOTES)],
        "skill": own(p for p in skills if not sync.explicit_only(p.parent)),
        "explicit-only skill": own(p for p in skills if sync.explicit_only(p.parent)),
        "agent definition": own(sorted((place / ".agents/agents").glob("*.md"))),
    }
    # The repositories a place lists reach it as the sync's copies of their skills (whole in
    # .codex/skills) and agents (in .claude/agents). What must arrive comes from each one's pinned
    # files, so a copy missing from the place fails rather than drops out of the expectation.
    for _, path, commit in sync.linked(place):
        pinned = sync.pinned_sources(path, commit)
        for name in sorted(m[1] for m in map(sync.SKILL.fullmatch, pinned) if m):
            kind = "explicit-only skill" if sync.skill_is_explicit(pinned, name) else "skill"
            files[kind].append((f".codex/skills/{name}/SKILL.md", sync.text(pinned[f".agents/skills/{name}/SKILL.md"])))
        for agent in sorted(filter(sync.AGENT.fullmatch, pinned)):
            files["agent definition"].append((".claude/agents/" + Path(agent).name, sync.text(pinned[agent])))
    return files


def markers(path: str, text: str, how: str) -> list[str]:
    if how in ("lines", "scratch"):
        lines = (line.strip() for line in text.splitlines())
        return [line for line in lines if line and not (line.startswith("<!--") and line.endswith("-->"))]
    if how == "description":
        fields, _ = sync.parse_frontmatter(text)
        return [fields["description"]]
    return [f"/{Path(path).parent.name}/SKILL.md"]


def expected(place: Path, harness: str, table: dict = EXPECTED) -> dict[str, list[str]]:
    """{file: its marker texts} for one harness in one place, from EXPECTED or OMITTED."""
    files = context_files(place)
    return {
        path: markers(path, text, ways[harness])
        for kind, ways in table.items()
        if harness in ways
        for path, text in files[kind]
    }


def request_text(bodies: list[bytes]) -> str:
    """Every string in the captured request bodies, decoded from JSON, one per line."""
    out: list[str] = []

    def walk(value) -> None:
        if isinstance(value, str):
            out.append(value)
        elif isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    for body in bodies:
        try:
            walk(json.loads(body))
        except ValueError:
            out.append(body.decode(errors="replace"))
    return "\n".join(out)


def missing(want: dict[str, list[str]], text: str) -> list[str]:
    """One line per file whose markers are not all in the text."""
    problems = []
    for path, texts in want.items():
        absent = [t for t in texts if t not in text]
        if absent:
            first = absent[0] if len(absent[0]) <= 70 else absent[0][:67] + "..."
            count = f"{len(absent)} of {len(texts)} lines" if len(texts) > 1 else "its marker"
            problems.append(f"{path}: {count} missing, first: {first!r}")
    return problems


def compare(place: Path, harness: str, text: str) -> list[str]:
    """Every problem with what one harness sent in one place: a file missing, or one that arrived though it must not."""
    # The root AGENTS.md names skills, rules and folders in its index; only what arrives outside it shows
    # that the harness delivered those files.
    instructions = set(markers("AGENTS.md", (place / "AGENTS.md").read_text(), "lines"))
    beyond = "\n".join(line for line in text.splitlines() if line.strip() not in instructions)
    want = expected(place, harness)
    problems = missing({p: m for p, m in want.items() if p == "AGENTS.md"}, text)
    problems += missing({p: m for p, m in want.items() if p != "AGENTS.md"}, beyond)
    for path, texts in expected(place, harness, OMITTED).items():
        if any(t in beyond for t in texts):
            problems.append(f"{path}: arrived, though {harness} must leave it out")
    return problems


def report(results: list[tuple[str, str, str, str]]) -> tuple[str, int]:
    """Results are (harness, place, status, detail) with status pass, FAIL or not checked."""
    lines = []
    width = max(len(r[1]) for r in results)
    for harness, place, status, detail in results:
        head = f"{harness:<9} {place:<{width}} {status}"
        lines.append(head + (f": {detail.splitlines()[0]}" if detail else ""))
        lines.extend("    " + line for line in detail.splitlines()[1:])
    count = {s: sum(1 for r in results if r[2] == s) for s in ("pass", "FAIL", "not checked")}
    skipped = sorted({r[0] for r in results if r[2] == "not checked"})
    summary = f"context-check: {count['pass']} passed, {count['FAIL']} failed"
    summary += f"; not checked: {', '.join(skipped)}" if skipped else ""
    lines.append(summary)
    return "\n".join(lines), 1 if count["FAIL"] else 0


# --- running the harnesses ----------------------------------------------------------------


class Capture(http.server.ThreadingHTTPServer):
    """Saves every request body and answers with an error, as a provider refusing the key would."""

    def __init__(self) -> None:
        self.bodies: list[bytes] = []
        server = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                server.bodies.append(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"type":"invalid_request_error","message":"context-check"}}')

            do_GET = do_POST

            def log_message(self, *args) -> None:
                pass

        super().__init__(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server_address[1]}"


def launch(harness: str, binary: str, place: Path, url: str, home: Path) -> tuple[list[str], dict[str, str]]:
    """The command and the extra environment that start one harness against the capture server."""
    if harness == "claude":
        env = {
            "CLAUDE_CONFIG_DIR": str(home / ".claude"),
            "ANTHROPIC_BASE_URL": url,
            "ANTHROPIC_API_KEY": "dummy",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        }
        # Only the project's settings: `.claude/settings.local.json` and `CLAUDE.local.md` are a
        # developer's own, and a hook there could supply a marker the repository does not.
        return [binary, "--setting-sources", "project", "-p", PROMPT], env
    if harness == "codex":
        codex_home = home / ".codex"
        codex_home.mkdir()
        (codex_home / "config.toml").write_text(
            'model = "gpt-5.5"\nmodel_provider = "capture"\ncheck_for_update_on_startup = false\n'
            f'[model_providers.capture]\nname = "capture"\nbase_url = "{url}/v1"\nenv_key = "CAPTURE_API_KEY"\n'
            'wire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n'
            # Codex loads `.codex/agents/` only in a trusted project.
            f'[projects.{json.dumps(str(place))}]\ntrust_level = "trusted"\n'
        )
        # Hook trust is per clone and outside the repository; the check tests what the hooks load.
        argv = [binary, "exec", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", PROMPT]
        return argv, {"CODEX_HOME": str(codex_home), "CAPTURE_API_KEY": "dummy"}
    config = {"provider": {"openai": {"options": {"baseURL": f"{url}/v1", "apiKey": "dummy"}}}, "model": "openai/gpt-5"}
    env = {"OPENCODE_CONFIG_CONTENT": json.dumps(config), "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1"}
    return [binary, "run", PROMPT], env


def scratch_machine(scratch: Path) -> Path:
    """The check's own per-machine folder, holding only SCRATCH_NOTES."""
    machine = scratch / "machine"
    (machine / sync.NOTES).parent.mkdir(parents=True)
    (machine / sync.NOTES).write_text(SCRATCH_NOTES)
    return machine


def check(harness: str, binary: str, place: Path, scratch: Path, machine: Path) -> tuple[str, str]:
    """Run one harness in a place and compare its requests with what the place's own files expect."""
    home = Path(tempfile.mkdtemp(prefix=f"{harness}-", dir=scratch))
    server = Capture()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    argv, extra = launch(harness, binary, place, server.url, home)
    # Only PATH from this shell: the scratch home keeps the user's own harness settings, logins
    # and keys out, so the check sees what the repository alone provides.
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "YOURTERMS_HOME": str(machine), "LANG": "C.UTF-8", **extra}
    log = home / "output.log"
    with open(log, "wb") as out:
        proc = subprocess.Popen(
            argv, cwd=place, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True
        )
        try:
            code = str(proc.wait(timeout=TIMEOUT))
        except subprocess.TimeoutExpired:
            code = f"timed out after {TIMEOUT} s"
        with contextlib.suppress(ProcessLookupError):  # the harness may leave helpers running
            os.killpg(proc.pid, signal.SIGKILL)
    server.shutdown()
    server.server_close()
    if not server.bodies:
        last = (log.read_text(errors="replace").strip().splitlines() or ["no output"])[-1]
        return "FAIL", f"sent no request to the capture server (exit {code}): {last[:160]}"
    problems = compare(place, harness, request_text(server.bodies))
    if problems:
        return "FAIL", "\n".join(problems)
    return "pass", f"{len(expected(place, harness))} files"


def places(checkouts: list[Path]) -> list[tuple[str, Path, bool]]:
    """(label, checkout, as a temporary worktree): each checkout as it is, then a worktree of it."""
    return [(c.name + (" worktree" if worktree else ""), c, worktree) for c in checkouts for worktree in (False, True)]


@contextlib.contextmanager
def temporary_worktree(checkout: Path, machine: Path):
    """A linked worktree of the checkout's HEAD with the harness files generated by `just sync`, as
    a fresh worktree of committed work has them; removed on the way out, whatever happened. It sits
    beside the checkout, where worktrees usually are, so a justfile that reaches a sibling checkout
    by a relative path works in it too. The sync, and the one a git hook runs, see `machine` as the
    per-machine folder, never the developer's."""
    # Under a git hook, act on this checkout, not the hook's repository.
    env = sync.git_env(YOURTERMS_HOME=str(machine))
    path = Path(tempfile.mkdtemp(prefix=f"{checkout.name}-context-check-", dir=checkout.parent))
    try:
        subprocess.run(["git", "-C", str(checkout), "worktree", "add", "--quiet", "--detach", str(path), "HEAD"], env=env, check=True)
        subprocess.run(["just", "sync"], cwd=path, env=env, check=True, stdout=subprocess.DEVNULL)
        yield path
    finally:
        subprocess.run(["git", "-C", str(checkout), "worktree", "remove", "--force", str(path)], env=env, capture_output=True)
        shutil.rmtree(path, ignore_errors=True)  # still there when `git worktree add` failed


def main() -> int:
    parser = argparse.ArgumentParser(description="Check what each harness loads where sessions start.")
    parser.add_argument("checkouts", nargs="*", type=Path, help="other checkouts to check, after this one")
    args = parser.parse_args()
    harnesses = sorted({h for table in (EXPECTED, OMITTED) for ways in table.values() for h in ways})
    results = []
    binaries = {}
    for harness in harnesses:
        binaries[harness] = shutil.which(harness)
        version = "not on PATH"
        if binaries[harness]:
            out = subprocess.run([binaries[harness], "--version"], capture_output=True, text=True).stdout
            version = (out.strip().splitlines() or ["unknown version"])[0]
        print(f"{harness}: {version}", flush=True)
    with tempfile.TemporaryDirectory(prefix="context-check-") as tmp:
        scratch = Path(tmp)
        machine = scratch_machine(scratch)
        for label, checkout, worktree in places([ROOT, *(c.resolve() for c in args.checkouts)]):
            with temporary_worktree(checkout, machine) if worktree else contextlib.nullcontext(checkout) as path:
                for harness in harnesses:
                    if not binaries[harness]:
                        results.append((harness, label, "not checked", f"`{harness}` is not on PATH"))
                        continue
                    print(f"running {harness} in {label}", flush=True)
                    results.append((harness, label, *check(harness, binaries[harness], path, scratch, machine)))
    results += [(harness, "every place", "not checked", reason) for harness, reason in NOT_CONFIGURED.items()]
    text, code = report(results)
    print(text)
    return code


if __name__ == "__main__":
    sys.exit(main())
