"""Frontmatter parsing, generated harness files, the root index and the shims in sync-agents.py.

Every harness reads what this script produces, so a misread list or scalar silently changes which
files a rule covers or what an agent is told, and a wrong settings file turns memory or AI
attribution back on or stops loading the developer's personal notes.
"""

import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest import mock

_spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).with_name("sync-agents.py"))
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)


def build(root, files):
    """The sync's generated files and problems for a tree with these files, as `main` computes them:
    nothing when a listed repository cannot be read."""
    repos, problems = sync.repositories(root, files)
    return sync.build(root, repos) if not problems else ({}, problems)


def tracked(root, files):
    repos, problems = sync.repositories(root, files)
    return sync.tracked_updates(root, files, repos) if not problems else ({}, problems)


def fields_of(frontmatter_lines):
    fields, _ = sync.parse_frontmatter("---\n" + "\n".join(frontmatter_lines) + "\n---\nbody\n")
    return fields


class ParseFrontmatter(unittest.TestCase):
    def test_inline_lists_keep_commas_inside_quotes(self):
        cases = [
            ('paths: ["**/*.{ts,tsx}"]', ["**/*.{ts,tsx}"]),
            ('paths: ["a/**", "b/*.md"]', ["a/**", "b/*.md"]),
            ("paths: ['it''s, here', plain]", ["it's, here", "plain"]),
            ("paths: [a, b]", ["a", "b"]),
            ("paths: []", []),
        ]
        for line, expected in cases:
            with self.subTest(line=line):
                self.assertEqual(fields_of([line])["paths"], expected)

    def test_block_list_and_quoted_scalars(self):
        fields = fields_of(['description: "Has: a colon"', "name: plain", "paths:", '  - "x/**"', "  - y/*.md"])
        self.assertEqual(fields, {"description": "Has: a colon", "name": "plain", "paths": ["x/**", "y/*.md"]})

    def test_rejects_what_it_cannot_read(self):
        cases = [["name: a", "name: b"], ["description: >", "  folded"], ["not a key line"]]
        for lines in cases:
            with self.subTest(lines=lines):
                with self.assertRaises(ValueError):
                    fields_of(lines)


class CodexAgent(unittest.TestCase):
    def test_instructions_survive_the_toml_round_trip(self):
        bodies = ["## Job\nPlain text.\n", "Uses ''' inside.\n", "Ends with a quote'", 'Backslash \\ and "quotes"\n']
        for body in bodies:
            with self.subTest(body=body):
                parsed = tomllib.loads(sync.codex_agent("x", "Does x.", body, ".agents/agents/x.md"))
                self.assertEqual(parsed["developer_instructions"], body)


class Build(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)
        return path

    def test_claude_settings_turn_memory_and_attribution_off(self):
        outputs, problems = build(self.root, [])
        self.assertEqual(problems, [])
        settings = json.loads(outputs[".claude/settings.json"])
        self.assertEqual(settings["autoMemoryEnabled"], False)
        self.assertEqual(settings["attribution"], {"commit": "", "pr": ""})

    def test_explicit_only_skill_is_marked_for_claude_code_and_its_codex_policy_not_copied(self):
        files = [
            self.write(".agents/skills/s/SKILL.md", "---\nname: s\ndescription: Use only when explicitly invoked.\n---\nBody\n"),
            self.write(".agents/skills/s/agents/openai.yaml", "policy:\n  allow_implicit_invocation: false\n"),
            self.write(".agents/skills/s/references/r.md", "Ref\n"),
        ]
        outputs, problems = build(self.root, files)
        self.assertEqual(problems, [])
        self.assertEqual(outputs[".claude/skills/s/SKILL.md"],
                         b"---\nname: s\ndescription: Use only when explicitly invoked.\n"
                         b"disable-model-invocation: true\n---\nBody\n")
        self.assertEqual(outputs[".claude/skills/s/references/r.md"], b"Ref\n")
        self.assertNotIn(".claude/skills/s/agents/openai.yaml", outputs)

    def test_agent_and_rule_reach_every_harness_format(self):
        files = [
            self.write(".agents/agents/rev.md", '---\nname: rev\ndescription: "Reviews: things."\n---\nPrompt.\n'),
            self.write(".agents/rules/py.md", '---\ndescription: "Python."\npaths:\n  - "scripts/**"\n---\nRule.\n'),
        ]
        outputs, problems = build(self.root, files)
        self.assertEqual(problems, [])
        self.assertEqual(outputs[".claude/agents/rev.md"], '---\nname: "rev"\ndescription: "Reviews: things."\n---\nPrompt.\n')
        self.assertEqual(tomllib.loads(outputs[".codex/agents/rev.toml"])["developer_instructions"], "Prompt.\n")
        self.assertEqual(outputs[".opencode/agents/rev.md"], '---\ndescription: "Reviews: things."\nmode: subagent\n---\nPrompt.\n')
        self.assertEqual(outputs[".claude/rules/py.md"], '---\npaths:\n  - "scripts/**"\n---\nRule.\n')

    def test_unreadable_sources_are_reported_and_generate_nothing(self):
        files = [
            self.write(".agents/agents/a.md", "No frontmatter.\n"),
            self.write(".agents/rules/r.md", '---\ndescription: "No paths."\n---\nRule.\n'),
        ]
        outputs, problems = build(self.root, files)
        self.assertEqual(len(problems), 2, problems)
        self.assertEqual(set(outputs), {".claude/settings.json", ".codex/hooks.json", ".opencode/opencode.json"})


class PersonalNotes(unittest.TestCase):
    """Each harness loads `config/AGENTS.local.md` of the per-machine folder at session start, and
    Claude Code and Codex also at subagent start; a missing file is skipped without a word."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        outputs, _ = build(self.home, [])
        self.outputs = outputs

    def run_hook(self, settings_path, event, env):
        """Run the hook a harness would run for an event, as it does: through a shell, the event on stdin."""
        (entry,) = json.loads(self.outputs[settings_path])["hooks"][event]
        (hook,) = entry["hooks"]
        self.assertEqual(hook["type"], "command")
        return subprocess.run(["sh", "-c", hook["command"]], input=json.dumps({"hook_event_name": event}),
                              env={"PATH": os.environ["PATH"], **env}, capture_output=True, text=True, check=True).stdout

    def test_claude_code_and_codex_hooks_hand_over_the_notes_at_session_and_subagent_start(self):
        notes = self.home / "machine/config/AGENTS.local.md"
        notes.parent.mkdir(parents=True)
        notes.write_text("Run ccsx in place of codex.\n")
        for path in (".claude/settings.json", ".codex/hooks.json"):
            for event in ("SessionStart", "SubagentStart"):
                with self.subTest(path=path, event=event):
                    out = json.loads(self.run_hook(path, event, {"YOURTERMS_HOME": str(self.home / "machine")}))
                    self.assertEqual(out["hookSpecificOutput"]["hookEventName"], event)
                    context = out["hookSpecificOutput"]["additionalContext"]
                    self.assertTrue(context.endswith("\n\nRun ccsx in place of codex.\n"), context)

    def test_every_hook_carries_its_title(self):
        # Without a status message Codex lists the hook as "Unnamed hook" when it asks for trust.
        for path in (".claude/settings.json", ".codex/hooks.json"):
            for event in ("SessionStart", "SubagentStart"):
                with self.subTest(path=path, event=event):
                    (entry,) = json.loads(self.outputs[path])["hooks"][event]
                    (hook,) = entry["hooks"]
                    self.assertEqual(hook["statusMessage"], "YourTerms: load your machine notes (config/AGENTS.local.md)")

    def test_without_yourterms_home_the_hook_reads_the_folder_in_the_home_directory(self):
        notes = self.home / ".yourterms/config/AGENTS.local.md"
        notes.parent.mkdir(parents=True)
        notes.write_text("Home notes.\n")
        out = json.loads(self.run_hook(".codex/hooks.json", "SessionStart", {"HOME": str(self.home)}))
        self.assertTrue(out["hookSpecificOutput"]["additionalContext"].endswith("\n\nHome notes.\n"))

    def test_a_missing_notes_file_prints_nothing(self):
        # Any output would reach the model as context, and a failing hook shows an error each session.
        for path in (".claude/settings.json", ".codex/hooks.json"):
            with self.subTest(path):
                self.assertEqual(self.run_hook(path, "SessionStart", {"YOURTERMS_HOME": str(self.home / "none")}), "")

    def test_opencode_lists_both_folders_whatever_yourterms_home_was_at_sync_time(self):
        # A path resolved at sync time stays in the file after YOURTERMS_HOME changes or is unset;
        # opencode expands `~/` and `{env:...}` itself when it starts.
        with mock.patch.dict(os.environ, {"YOURTERMS_HOME": "/srv/dev"}):
            moved, _ = build(self.home, [])
        with mock.patch.dict(os.environ):
            os.environ.pop("YOURTERMS_HOME", None)
            unset_after, _ = build(self.home, [])
        want = ["~/.yourterms/config/AGENTS.local.md", "{env:YOURTERMS_HOME}/config/AGENTS.local.md"]
        self.assertEqual(json.loads(moved[".opencode/opencode.json"])["instructions"], want)
        self.assertEqual(unset_after[".opencode/opencode.json"], moved[".opencode/opencode.json"])

    def test_notes_longer_than_the_harnesses_pass_on_whole_are_warned_about(self):
        notes = self.home / "config/AGENTS.local.md"
        notes.parent.mkdir(parents=True)
        cases = [(8000, False), (8001, True)]
        for size, warned in cases:
            with self.subTest(size=size):
                notes.write_text("x" * size)
                with mock.patch.dict(os.environ, {"YOURTERMS_HOME": str(self.home)}):
                    self.assertEqual(sync.notes_warning() is not None, warned)


class SharedConventions(unittest.TestCase):
    """A tree that uses this repository's conventions from beside it, listing it and maybe others, gets
    their agents and skills, this repository's rules and root rules, and an index of them all, each
    as the commit it pins holds them."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        # A space in the path: links to the checkout must survive in the generated copies. The checkout
        # sits where the tree's link `.shared` would lead, so the tests need no symbolic link.
        self.tree = Path(tmp.name) / "my tree"
        self.here = self.tree / ".shared"
        self.write(self.here, "AGENTS.md", f"# Shared\nWhat this repository holds.\n{sync.SHARED_BEGIN}\nRead the [notes](docs/n.md).\n\n"
                   "## Safety\n\nSee [docs/a.md](docs/a.md), [the rule](docs/b.md#c), [below](#safety) and "
                   f"[a page](https://example.com).\n{sync.SHARED_END}\n\n## Index\n\n{sync.INDEX_BEGIN}\n{sync.INDEX_END}\n")
        self.write(self.here, ".agents/agents/rev.md", '---\nname: rev\ndescription: "Reviews."\n---\nReview.\n')
        self.write(self.here, ".agents/rules/py.md",
                   '---\ndescription: "Python."\npaths: ["*.py"]\n---\nRead [the guide](../../docs/g.md#x).\n')
        self.write(self.here, ".agents/skills/own/SKILL.md",
                   '---\nname: own\ndescription: "Does its own thing."\n---\nSee [the guide](../../../docs/g.md).\n')
        self.write(self.here, ".gitignore", "AGENTS.local.md\n")
        self.write(self.here, ".agents/rules/AGENTS.local.md", "A developer's own notes, never shared.\n")
        self.write(self.here, ".agents/rules/new.md", '---\ndescription: "New."\npaths: ["x"]\n---\nUntracked.\n')
        self.env = sync.git_env(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t",
                                GIT_AUTHOR_EMAIL="t@example.com", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com")
        self.git(self.here, "init", "-q")
        self.git(self.here, "add", "AGENTS.md", ".gitignore", ".agents/agents", ".agents/rules/py.md", ".agents/skills")
        self.pin = self.commit(self.here)
        self.pin_to(self.pin)
        patch = mock.patch.multiple(sync, HERE=self.here.resolve(), ROOT=self.tree)
        patch.start()
        self.addCleanup(patch.stop)
        patch = mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, root, path, text):
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_bytes(text.encode())  # as given, line endings included
        return path

    def git(self, repo, *args):
        return subprocess.run(["git", *args], cwd=repo, env=self.env, check=True, capture_output=True, text=True).stdout

    def commit(self, repo):
        self.git(repo, "commit", "-qm", "x")
        return self.git(repo, "rev-parse", "HEAD").strip()

    def pin_to(self, commit, more=""):
        self.write(self.tree, sync.LINKED, f"# name folder commit\nshared my-shared {commit}\n{more}")

    def tree_agents_md(self):
        return self.write(self.tree, "AGENTS.md", f"# Tree\n\n{sync.SHARED_BEGIN}\nstale\n{sync.SHARED_END}\n\n"
                          f"## Instruction index\n\n{sync.INDEX_BEGIN}\n{sync.INDEX_END}\n")

    def test_tracked_agents_rules_and_skills_come_from_the_shared_repository(self):
        files = [self.write(self.tree, ".agents/agents/own.md", '---\nname: own\ndescription: "Own."\n---\nOwn.\n')]
        outputs, problems = build(self.tree, files)
        self.assertEqual(problems, [])
        self.assertIn(".claude/agents/rev.md", outputs)
        self.assertIn(".claude/agents/own.md", outputs)
        # Ignored and untracked files there stay out.
        self.assertNotIn(".claude/rules/AGENTS.local.md", outputs)
        self.assertNotIn(".claude/rules/new.md", outputs)
        # The copies sit in the other tree, so their links name the files there, in brackets for the space.
        guide = (self.here / "docs/g.md").resolve().as_posix()
        self.assertEqual(outputs[".claude/rules/py.md"], f'---\npaths:\n  - "*.py"\n---\nRead [the guide](<{guide}#x>).\n')
        # The skill reaches Claude Code and opencode in .claude/skills and Codex in .codex/skills.
        skill = f'---\nname: own\ndescription: "Does its own thing."\n---\nSee [the guide](<{guide}>).\n'.encode()
        self.assertEqual(outputs[".claude/skills/own/SKILL.md"], skill)
        self.assertEqual(outputs[".codex/skills/own/SKILL.md"], skill)

    def test_everything_comes_from_the_pinned_commit(self):
        # The checkout moves past the commit the tree's CI checks against: a rule's scope, a reviewer's
        # prompt, an explicit-only switch, a new description, a removed skill and new root rules there
        # change nothing in the tree until the pin moves, so the index and the copies never disagree.
        self.tree_agents_md()
        before = (tracked(self.tree, ["AGENTS.md"]), build(self.tree, []))
        self.write(self.here, ".agents/rules/py.md", '---\ndescription: "Python."\npaths: ["**/*.py"]\n---\nRule.\n')
        self.write(self.here, ".agents/agents/rev.md", '---\nname: rev\ndescription: "Reviews."\n---\nNew reviewer.\n')
        self.write(self.here, ".agents/skills/own/agents/openai.yaml", "policy:\n  allow_implicit_invocation: false\n")
        self.write(self.here, ".agents/skills/own/SKILL.md", '---\nname: own\ndescription: "Changed."\n---\nSkill.\n')
        self.write(self.here, "AGENTS.md", (self.here / "AGENTS.md").read_text().replace("## Safety", "## Safety first"))
        self.git(self.here, "add", "-A", ".agents", "AGENTS.md")
        moved = self.commit(self.here)
        self.assertEqual((tracked(self.tree, ["AGENTS.md"]), build(self.tree, [])), before)
        outputs, _ = build(self.tree, [])
        self.assertEqual(outputs[".claude/rules/py.md"].split("---\n")[1], 'paths:\n  - "*.py"\n')
        self.assertEqual(outputs[".claude/agents/rev.md"], '---\nname: "rev"\ndescription: "Reviews."\n---\nReview.\n')
        self.git(self.here, "rm", "-rq", ".agents/skills")
        self.commit(self.here)
        self.assertEqual((tracked(self.tree, ["AGENTS.md"]), build(self.tree, [])), before)
        # Moving the pin brings every change at once: the rule, the reviewer, and the switch to the
        # copies together with the skill's leaving the index.
        self.pin_to(moved)
        outputs, _ = build(self.tree, [])
        self.assertEqual(outputs[".claude/rules/py.md"], '---\npaths:\n  - "**/*.py"\n---\nRule.\n')
        self.assertTrue(outputs[".claude/agents/rev.md"].endswith("---\nNew reviewer.\n"))
        self.assertIn("matching `**/*.py`", sync.build_index(sync.repositories(self.tree, [])[0]))
        self.assertIn(b"disable-model-invocation: true", outputs[".claude/skills/own/SKILL.md"])
        self.assertEqual(outputs[".codex/skills/own/agents/openai.yaml"], b"policy:\n  allow_implicit_invocation: false\n")
        self.assertNotIn(".claude/skills/own/agents/openai.yaml", outputs)
        self.assertNotIn("own", sync.build_index(sync.repositories(self.tree, [])[0]))

    def test_a_link_inside_a_skill_reaches_the_pinned_copy_of_its_file(self):
        self.write(self.here, ".agents/skills/own/SKILL.md", '---\nname: own\ndescription: "Own."\n---\nSee [guide](references/guide.md).\n')
        self.write(self.here, ".agents/skills/own/references/guide.md", "Pinned guide.\n")
        self.git(self.here, "add", "-A", ".agents/skills")
        self.pin_to(self.commit(self.here))
        before = build(self.tree, [])
        self.write(self.here, ".agents/skills/own/references/guide.md", "Different guide.\n")
        self.git(self.here, "add", "-A", ".agents/skills")
        self.commit(self.here)
        self.git(self.here, "rm", "-rq", ".agents/skills/own/references")
        self.commit(self.here)
        outputs, problems = build(self.tree, [])
        self.assertEqual((outputs, problems), before)
        for copy in (".claude/skills/own", ".codex/skills/own"):
            self.assertTrue(outputs[f"{copy}/SKILL.md"].endswith(b"See [guide](references/guide.md).\n"), copy)
            self.assertEqual(outputs[f"{copy}/references/guide.md"], b"Pinned guide.\n")

    def test_a_failed_sync_changes_nothing_on_disk(self):
        # A listed commit the checkout lacks must not cost the tree its generated reviewers and skills.
        self.tree_agents_md()
        env = self.env
        for args in (["init", "-q"], ["add", "AGENTS.md", sync.LINKED]):
            subprocess.run(["git", *args], cwd=self.tree, env=env, check=True, capture_output=True)
        argv = ["sync-agents.py", "--quiet"]
        with mock.patch.object(sys, "argv", argv), mock.patch("sys.stdout", new=io.StringIO()):
            self.assertEqual(sync.main(), 0)
        on_disk = {p.relative_to(self.tree).as_posix(): p.read_bytes()
                   for p in self.tree.rglob("*") if p.is_file() and ".git" not in p.parts and ".shared" not in p.parts}
        self.assertIn(".claude/agents/rev.md", on_disk)
        self.pin_to("0" * 40)
        on_disk[sync.LINKED] = (self.tree / sync.LINKED).read_bytes()
        with mock.patch.object(sys, "argv", argv), mock.patch("sys.stderr", new=io.StringIO()) as err:
            self.assertEqual(sync.main(), 1)
        self.assertIn("nothing written", err.getvalue())
        self.assertEqual({p.relative_to(self.tree).as_posix(): p.read_bytes()
                          for p in self.tree.rglob("*") if p.is_file() and ".git" not in p.parts and ".shared" not in p.parts},
                         on_disk)

    def test_files_with_windows_line_endings_read_as_the_same_text(self):
        self.write(self.here, ".agents/rules/py.md", '---\r\ndescription: "Python."\r\npaths: ["*.py"]\r\n---\r\nRule.\r\n')
        self.write(self.here, ".agents/skills/own/SKILL.md", '---\r\nname: own\r\ndescription: "Does its own thing."\r\n---\r\nSkill.\r\n')
        self.git(self.here, "-c", "core.autocrlf=false", "add", "-A", ".agents")
        self.pin_to(self.commit(self.here))
        index = sync.build_index(sync.repositories(self.tree, [])[0])
        self.assertIn("- In a `shared` worktree, read its `.agents/rules/py.md` before changing files matching `*.py`.\n", index)
        self.assertIn("- Use the `own` skill (`.claude/skills/own/SKILL.md`) for a request it fits: Does its own thing.\n", index)

    def test_this_repository_writes_no_codex_skills_and_leaves_a_developers_own_there(self):
        # Codex reads .agents/skills here already and would list a second copy twice; a skill a
        # developer keeps in .codex/skills is theirs.
        here = self.here.resolve()
        self.write(here, ".codex/skills/mine/SKILL.md", "---\nname: mine\ndescription: Mine.\n---\n")
        with mock.patch.object(sync, "ROOT", here):
            repos, problems = sync.repositories(here, sync.repo_files(here))
            outputs, more = sync.build(here, repos)
            owned = sync.owned_existing(here, repos)
        self.assertEqual(problems + more, [])
        self.assertIn(".claude/skills/own/SKILL.md", outputs)
        self.assertFalse([p for p in outputs if p.startswith(".codex/skills/")])
        self.assertNotIn(".codex/skills/mine/SKILL.md", owned)

    def test_a_tree_that_does_not_list_this_checkout_is_told_so(self):
        (self.tree / sync.LINKED).unlink()
        _, problems = build(self.tree, [])
        self.assertEqual(problems, [f"{sync.LINKED}: lists no checkout of {self.here.resolve()}, whose conventions "
                                    "this tree uses, so none of its rules, agents or skills reach it"])

    def test_a_name_in_both_is_a_problem(self):
        files = [self.write(self.tree, ".agents/agents/rev.md", '---\nname: rev\ndescription: "Mine."\n---\nMine.\n'),
                 self.write(self.tree, ".agents/skills/own/SKILL.md", '---\nname: own\ndescription: "Mine."\n---\nMine.\n')]
        outputs, problems = build(self.tree, files)
        self.assertEqual(problems, [".agents/skills/own/SKILL.md: the shared conventions already have a skill of this name",
                                    ".agents/agents/rev.md: the shared conventions already have an agent of this name"])
        self.assertEqual(outputs[".claude/skills/own/SKILL.md"], b'---\nname: own\ndescription: "Mine."\n---\nMine.\n')

    def test_root_agents_md_gets_the_shared_rules_and_an_index_of_every_linked_repository(self):
        updates, problems = tracked(self.tree, [self.tree_agents_md()])
        self.assertEqual(problems, [])
        self.assertEqual(updates["AGENTS.md"], (
            f"# Tree\n\n{sync.SHARED_BEGIN}\n"
            "<!-- Written by `just sync` from the root AGENTS.md of the repository whose conventions this one uses; "
            "do not edit by hand. -->\n\n"
            "Read the notes (`docs/n.md`).\n\n"
            "### Safety\n\nSee `docs/a.md`, the rule (`docs/b.md#c`), [below](#safety) and [a page](https://example.com).\n"
            f"{sync.SHARED_END}\n\n## Instruction index\n\n{sync.INDEX_BEGIN}\n"
            "<!-- Written by `just sync` from the files listed; do not edit by hand. -->\n"
            "- Read `.claude/rules/py.md` before changing files matching `*.py`.\n"
            "- In a `shared` worktree, read its `.agents/rules/py.md` before changing files matching `*.py`.\n"
            "- Use the `own` skill (`.claude/skills/own/SKILL.md`) for a request it fits: Does its own thing.\n"
            f"{sync.INDEX_END}\n"))

    def test_a_pinned_commit_the_checkout_lacks_is_a_problem_and_changes_nothing(self):
        self.tree_agents_md()
        self.pin_to("0" * 40)
        updates, problems = tracked(self.tree, ["AGENTS.md"])
        self.assertNotIn("AGENTS.md", updates)
        self.assertEqual(problems, [f"{sync.LINKED}: shared commit {'0' * 40} is not in `.shared`; "
                                    "pull that checkout's main, then run `just sync`"])

    def test_another_linked_repository_joins_the_same_index_and_harness_files(self):
        other = self.tree / ".other"
        self.write(other, "AGENTS.md", "# Other\n")
        self.write(other, "apps/AGENTS.md", "# Apps\n")
        self.write(other, ".agents/rules/ts.md", '---\ndescription: "TS."\npaths: ["apps/**"]\n---\nRule.\n')
        self.write(other, ".agents/skills/ship/SKILL.md", '---\nname: ship\ndescription: "Ships."\n---\nShip.\n')
        self.write(other, ".agents/agents/checker.md", '---\nname: checker\ndescription: "Checks."\n---\nCheck.\n')
        self.git(other, "init", "-q")
        self.git(other, "add", "-A")
        self.pin_to(self.pin, f"other other {self.commit(other)}\n")
        outputs, problems = build(self.tree, [])
        self.assertEqual(problems, [])
        self.assertIn(".codex/skills/ship/SKILL.md", outputs)
        self.assertIn(".claude/agents/checker.md", outputs)
        self.assertNotIn(".claude/rules/ts.md", outputs)  # its rules apply to its own files only
        index = sync.build_index(sync.repositories(self.tree, [])[0])
        self.assertIn("- In a `other` worktree, read its `apps/AGENTS.md` before changing files in `apps/`.\n", index)
        self.assertIn("- In a `other` worktree, read its `.agents/rules/ts.md` before changing files matching `apps/**`.\n", index)
        self.assertIn("- Use the `ship` skill (`.claude/skills/ship/SKILL.md`) for a request it fits: Ships.\n", index)

    def test_shared_rules_without_their_markers_are_a_problem(self):
        self.write(self.here, "AGENTS.md", f"# Shared\n\n## Safety\n\nRules.\n\n## Index\n\n{sync.INDEX_BEGIN}\n{sync.INDEX_END}\n")
        self.git(self.here, "add", "AGENTS.md")
        self.pin_to(self.commit(self.here))
        _, problems = tracked(self.tree, [self.tree_agents_md()])
        self.assertEqual(problems, [f"{self.here.resolve() / 'AGENTS.md'}: missing {sync.SHARED_BEGIN} ... {sync.SHARED_END} "
                                    "around its shared rules, so they cannot be copied"])

    def test_a_tree_without_the_shared_rules_block_is_a_problem(self):
        files = [self.write(self.tree, "AGENTS.md", f"{sync.INDEX_BEGIN}{sync.INDEX_END}\n")]
        _, problems = tracked(self.tree, files)
        self.assertEqual(problems, [f"AGENTS.md: missing {sync.SHARED_BEGIN} ... {sync.SHARED_END} block"])


class WorktreeHook(unittest.TestCase):
    def test_a_new_worktree_is_synced_as_its_own_repository(self):
        # `git worktree add` runs post-checkout from the checkout it was given, so the script beside the
        # hook is the other checkout's; run as such, the worktree would take this repository as shared.
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo, wt, bin_dir = Path(tmp.name) / "repo", Path(tmp.name) / "wt", Path(tmp.name) / "bin"
        (repo / "scripts").mkdir(parents=True)
        shutil.copy(Path(__file__).with_name("sync-agents.py"), repo / "scripts/sync-agents.py")
        shutil.copytree(Path(__file__).parent.parent / ".githooks", repo / ".githooks")
        (repo / ".agents/rules").mkdir(parents=True)
        (repo / ".agents/rules/py.md").write_text('---\ndescription: "Python."\npaths: ["*.py"]\n---\nRule.\n')
        (repo / "AGENTS.md").write_text(f"# Repo\n\n## Instruction index\n\n{sync.INDEX_BEGIN}\n{sync.INDEX_END}\n")
        # The hooks call `python3`; give them the interpreter running the tests under that name.
        bin_dir.mkdir()
        (bin_dir / "python3").write_text(f'#!/bin/sh\nexec "{Path(sys.executable).as_posix()}" "$@"\n')
        (bin_dir / "python3").chmod(0o755)
        env = sync.git_env(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t",
                           GIT_AUTHOR_EMAIL="t@example.com", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com",
                           YOURTERMS_HOME=str(Path(tmp.name) / "home"),
                           PATH=os.pathsep.join([str(bin_dir), os.environ.get("PATH", "")]))
        for args in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "x"], ["config", "core.hooksPath", ".githooks"]):
            subprocess.run(["git", *args], cwd=repo, env=env, check=True)
        result = subprocess.run(["git", "worktree", "add", "-q", "--detach", str(wt)], cwd=repo, env=env,
                                capture_output=True, text=True, check=True)
        self.assertNotIn("problem", result.stderr)
        self.assertIn("- Read `.agents/rules/py.md` before changing files matching `*.py`.", (wt / "AGENTS.md").read_text())


class TrackedUpdates(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)
        return path

    def test_index_lists_nested_instructions_rules_and_skills_and_keeps_the_rest(self):
        files = [
            self.write("AGENTS.md", f"# Root\n\n## Instruction index\n\n{sync.INDEX_BEGIN}\nstale\n{sync.INDEX_END}\nAfter.\n"),
            self.write("apps/web/AGENTS.md", "# Web\n"),
            self.write(".agents/rules/py.md", '---\ndescription: "Python."\npaths: ["scripts/**", justfile]\n---\nRule.\n'),
            self.write(".agents/skills/tidy/SKILL.md", '---\nname: tidy\ndescription: "Tidies code. Use when asked to tidy."\n---\nBody.\n'),
        ]
        updates, problems = tracked(self.root, sorted(files))
        self.assertEqual(problems, [])
        self.assertEqual(updates["AGENTS.md"], (
            f"# Root\n\n## Instruction index\n\n{sync.INDEX_BEGIN}\n"
            "<!-- Written by `just sync` from the files listed; do not edit by hand. -->\n"
            "- Read `apps/web/AGENTS.md` before changing files in `apps/web/`.\n"
            "- Read `.agents/rules/py.md` before changing files matching `scripts/**`, `justfile`.\n"
            "- Use the `tidy` skill (`.agents/skills/tidy/SKILL.md`) for a request it fits: Tidies code. Use when asked to tidy.\n"
            f"{sync.INDEX_END}\nAfter.\n"))

    def test_missing_shim_is_written_and_a_wrong_one_left_to_the_pairs_check(self):
        files = [
            self.write("AGENTS.md", f"{sync.INDEX_BEGIN}{sync.INDEX_END}\n"),
            self.write("CLAUDE.md", "Other text\n"),
            self.write("apps/web/AGENTS.md", "# Web\n"),
        ]
        updates, problems = tracked(self.root, files)
        self.assertEqual(updates["apps/web/CLAUDE.md"], "@AGENTS.md\n")
        self.assertNotIn("CLAUDE.md", updates)
        self.assertEqual(problems, [])

    def test_root_without_the_index_block_is_reported(self):
        files = [self.write("AGENTS.md", "# Root\n"), self.write("CLAUDE.md", "@AGENTS.md\n")]
        updates, problems = tracked(self.root, files)
        self.assertNotIn("AGENTS.md", updates)
        self.assertIn("missing", problems[0])


class GitEnv(unittest.TestCase):
    def test_git_settings_passed_through_the_environment_stay_out(self):
        # A harness or CI that sets core.hooksPath this way would otherwise reach every test repository.
        passed = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "core.hooksPath", "GIT_CONFIG_VALUE_0": "/x",
                  "GIT_CONFIG_PARAMETERS": "'core.hooksPath'='/x'", "GIT_DIR": "/x"}
        with mock.patch.dict(os.environ, {**passed, "GIT_AUTHOR_NAME": "kept"}):
            env = sync.git_env(GIT_CONFIG_NOSYSTEM="1")
        self.assertEqual([k for k in passed if k in env], [])
        self.assertEqual((env["GIT_AUTHOR_NAME"], env["GIT_CONFIG_NOSYSTEM"]), ("kept", "1"))


class WriteAtomically(unittest.TestCase):
    def test_a_replaced_file_keeps_its_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "settings.json"
            target.write_text("old")
            target.chmod(0o600)  # Windows keeps only the read-only flag, so there it reads 0o666
            mode = target.stat().st_mode & 0o777
            sync.write_atomically(target, b"new")
            self.assertEqual((target.read_text(), target.stat().st_mode & 0o777), ("new", mode))


if __name__ == "__main__":
    unittest.main()
