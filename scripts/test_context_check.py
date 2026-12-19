"""What context-check.py expects each harness to load, how it finds it in a request, and its report.

A wrong expectation or a marker found where it is not makes the check pass while a harness has
silently stopped loading its instructions, which is the failure the check exists to catch.
"""

import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path, PureWindowsPath
from unittest import mock

_spec = importlib.util.spec_from_file_location("context_check", Path(__file__).with_name("context-check.py"))
cc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cc)

AGENTS = "# Project\n\nFirst rule.\n\n<!-- BEGIN GENERATED INDEX -->\n- Read `x/AGENTS.md` first.\n"
LINES = ["# Project", "First rule.", "- Read `x/AGENTS.md` first."]
NOTES_LINES = ["# Context-check notes", "The personal notes reached this harness."]
NOTES = {"$YOURTERMS_HOME/config/AGENTS.local.md": NOTES_LINES}


def hook_repository(folder: Path) -> tuple[dict[str, str], callable]:
    """A repository with one commit, standing in for the one a git hook runs in: the location
    variables git would set for it, and a reading of its branches and index to compare later."""
    env = cc.sync.git_env(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t",
                          GIT_AUTHOR_EMAIL="t@example.com", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com")
    (folder / "staged.txt").write_text("staged\n")
    for args in (["init", "--quiet"], ["add", "."], ["commit", "--quiet", "-m", "hook's own"]):
        subprocess.run(["git", "-C", str(folder), *args], env=env, check=True, capture_output=True)
    git_dir = folder / ".git"

    def state():
        refs = subprocess.run(["git", "-C", str(folder), "show-ref"], env=env, check=True, capture_output=True).stdout
        return refs, (git_dir / "index").read_bytes()

    return {"GIT_DIR": str(git_dir), "GIT_INDEX_FILE": str(git_dir / "index")}, state


def place_with(test: unittest.TestCase, files: dict[str, str]) -> Path:
    tmp = tempfile.TemporaryDirectory()
    test.addCleanup(tmp.cleanup)
    root = Path(tmp.name)
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text)
    return root


class Expected(unittest.TestCase):
    def setUp(self):
        self.place = place_with(
            self,
            {
                "AGENTS.md": AGENTS,
                "scripts/sync-agents.py": "",  # a repository with its own conventions
                ".agents/skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha does things.\n---\nbody\n",
                ".agents/skills/beta/SKILL.md": '---\nname: beta\ndescription: "Use only when explicitly invoked: beta."\n---\n',
                ".agents/skills/beta/agents/openai.yaml": "policy:\n  allow_implicit_invocation: false\n",
                ".agents/agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews one change.\n---\nprompt\n",
            }
        )

    def test_each_harness_expects_what_it_sends_at_session_start(self):
        # Claude Code and Codex hide explicit-only skills from the model; Codex lists skills by
        # path and defers its agent tools; opencode lists every skill and agent, and whether it hides an
        # explicit-only one is not checked.
        cases = {
            "claude": {
                "AGENTS.md": LINES,
                **NOTES,
                ".agents/skills/alpha/SKILL.md": ["Alpha does things."],
                ".agents/agents/reviewer.md": ["Reviews one change."],
            },
            "codex": {"AGENTS.md": LINES, **NOTES, ".agents/skills/alpha/SKILL.md": ["/alpha/SKILL.md"]},
            "opencode": {
                "AGENTS.md": LINES,
                **NOTES,
                ".agents/skills/alpha/SKILL.md": ["Alpha does things."],
                ".agents/agents/reviewer.md": ["Reviews one change."],
            },
        }
        for harness, want in cases.items():
            with self.subTest(harness):
                self.assertEqual(cc.expected(self.place, harness), want)


    def test_an_explicit_only_skill_that_arrives_fails_where_it_must_be_left_out(self):
        # Claude Code and Codex must keep explicit-only skills from the model; opencode is not checked for them.
        sent = ["Alpha does things.", "/alpha/SKILL.md", "Reviews one change.", *LINES, *NOTES_LINES]
        leaked = cc.request_text([json.dumps({"input": [*sent, "Use only when explicitly invoked: beta.", "/beta/SKILL.md"]}).encode()])
        cases = {
            "claude": [".agents/skills/beta/SKILL.md: arrived, though claude must leave it out"],
            "codex": [".agents/skills/beta/SKILL.md: arrived, though codex must leave it out"],
            "opencode": [],
        }
        for harness, problems in cases.items():
            with self.subTest(harness):
                self.assertEqual(cc.compare(self.place, harness, leaked), problems)


class LinkedRepositories(unittest.TestCase):
    """A place that lists other repositories expects their skills and agents, as their pinned files say."""

    def setUp(self):
        self.place = place_with(self, {
            "AGENTS.md": AGENTS,
            ".agents/agents/own.md": "---\nname: own\ndescription: Own job.\n---\nprompt\n",
        })
        other = self.place / ".other"
        files = {
            ".agents/skills/tidy/SKILL.md": "---\nname: tidy\ndescription: Tidies code.\n---\nbody\n",
            ".agents/skills/ship/SKILL.md": '---\nname: ship\ndescription: "Use only when explicitly invoked: ships."\n---\n',
            ".agents/skills/ship/agents/openai.yaml": "policy:\n  allow_implicit_invocation: false\n",
            ".agents/agents/check.md": "---\nname: check\ndescription: Checks one change.\n---\nprompt\n",
        }
        for path, text in files.items():
            (other / path).parent.mkdir(parents=True, exist_ok=True)
            (other / path).write_text(text)
        env = cc.sync.git_env(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t",
                              GIT_AUTHOR_EMAIL="t@example.com", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com")
        for args in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "x"]):
            subprocess.run(["git", *args], cwd=other, env=env, check=True, capture_output=True)
        commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=other, env=env, check=True, capture_output=True,
                                text=True).stdout.strip()
        (self.place / ".agents/repos.txt").write_text(f"# name folder commit\nother other {commit}\n")

    def test_the_pinned_skills_and_agents_are_expected_even_when_their_copies_are_missing(self):
        # No copy exists in the place: the expectation still holds them, so a sync that lost them fails.
        files = {kind: [path for path, _ in entries] for kind, entries in cc.context_files(self.place).items()}
        self.assertEqual(files["skill"], [".codex/skills/tidy/SKILL.md"])
        self.assertEqual(files["explicit-only skill"], [".codex/skills/ship/SKILL.md"])
        self.assertEqual(files["agent definition"], [".agents/agents/own.md", ".claude/agents/check.md"])
        self.assertEqual(cc.expected(self.place, "claude")[".codex/skills/tidy/SKILL.md"], ["Tidies code."])
        problems = cc.compare(self.place, "claude", cc.request_text([json.dumps({"input": [AGENTS, *NOTES_LINES]}).encode()]))
        self.assertIn(".codex/skills/tidy/SKILL.md: its marker missing, first: 'Tidies code.'", problems)

    def test_a_list_with_only_comments_lists_nothing(self):
        # A developer's own .codex/skills are then not this repository's to check.
        (self.place / ".agents/repos.txt").write_text("# name folder commit\n")
        (self.place / ".codex/skills/mine").mkdir(parents=True)
        (self.place / ".codex/skills/mine/SKILL.md").write_text("---\nname: mine\ndescription: Mine.\n---\n")
        files = {kind: [path for path, _ in entries] for kind, entries in cc.context_files(self.place).items()}
        self.assertEqual((files["skill"], files["explicit-only skill"]), ([], []))
        self.assertEqual(files["agent definition"], [".agents/agents/own.md"])
        self.assertEqual(cc.compare(self.place, "claude", cc.request_text([json.dumps(
            {"input": [AGENTS, *NOTES_LINES, "Own job."]}).encode()])), [])


class IndexIsNoProof(unittest.TestCase):
    def test_a_skill_named_only_in_the_root_index_counts_as_missing(self):
        index = "- Use the `tidy` skill (`.agents/skills/tidy/SKILL.md`) for a request it fits: Tidies code.\n"
        place = place_with(self, {
            "AGENTS.md": AGENTS + index,
            "scripts/sync-agents.py": "",
            ".agents/skills/tidy/SKILL.md": "---\nname: tidy\ndescription: Tidies code.\n---\nbody\n",
        })
        only_root = cc.request_text([json.dumps({"input": [AGENTS + index, *NOTES_LINES]}).encode()])
        listed = cc.request_text([json.dumps({"input": [AGENTS + index, *NOTES_LINES, "tidy: Tidies code. (r0/tidy/SKILL.md)"]}).encode()])
        for harness in ("claude", "codex", "opencode"):
            with self.subTest(harness):
                self.assertEqual([p.split(":")[0] for p in cc.compare(place, harness, only_root)], [".agents/skills/tidy/SKILL.md"])
                self.assertEqual(cc.compare(place, harness, listed), [])


class Places(unittest.TestCase):
    def test_each_checkout_given_is_checked_as_it_is_and_as_a_worktree(self):
        this, other = Path("/repos/public"), Path("/repos/other")
        self.assertEqual(
            cc.places([this, other]),
            [("public", this, False), ("public worktree", this, True), ("other", other, False), ("other worktree", other, True)],
        )

    def test_paths_are_written_with_forward_slashes_on_windows_too(self):
        # The tables and the harnesses' requests write `/`; a native `\\` would never match.
        path = PureWindowsPath("C:/repo/.agents/skills/alpha/SKILL.md")
        self.assertEqual(cc.relative(path, PureWindowsPath("C:/repo")), ".agents/skills/alpha/SKILL.md")

    def test_claude_code_reads_only_the_project_settings(self):
        # A hook in a developer's .claude/settings.local.json, or their CLAUDE.local.md, would
        # otherwise supply markers the repository does not (checked against Claude Code 2.1.346).
        argv, _ = cc.launch("claude", "claude", Path("/repo"), "http://127.0.0.1:1", Path("/home"))
        self.assertEqual(argv[argv.index("--setting-sources") + 1], "project")

    def test_codex_runs_the_project_hooks_without_a_trust_entry(self):
        # `codex exec` silently skips hooks not trusted in /hooks, and the scratch home has no trust.
        with tempfile.TemporaryDirectory() as home:
            argv, _ = cc.launch("codex", "codex", Path("/repo"), "http://127.0.0.1:1", Path(home))
        self.assertIn("--dangerously-bypass-hook-trust", argv)

    def test_the_harness_gets_the_checks_own_notes_even_when_the_developer_moved_theirs(self):
        # A stand-in harness records the per-machine folder it was given and the notes it finds there.
        scratch = place_with(self, {})
        place = place_with(self, {"AGENTS.md": AGENTS})
        harness = scratch / "harness"
        harness.write_text('#!/bin/sh\nprintf "%s\\n" "$YOURTERMS_HOME" > seen; cat "$YOURTERMS_HOME/config/AGENTS.local.md" >> seen\n')
        harness.chmod(0o755)
        machine = cc.scratch_machine(scratch)
        with mock.patch.dict(os.environ, {"YOURTERMS_HOME": "/srv/developer"}):
            cc.check("opencode", str(harness), place, scratch, machine)
        self.assertEqual((place / "seen").read_text(), f"{machine}\n# Context-check notes\n\nThe personal notes reached this harness.\n")


class Worktree(unittest.TestCase):
    """The temporary worktree, in a temporary repository with git's user and system config shut out."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "empty.gitconfig").write_text("")
        env = {
            "GIT_CONFIG_GLOBAL": str(self.root / "empty.gitconfig"),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.com",
        }
        # Also without git's location variables, which a git hook sets for its own repository.
        patch = mock.patch.dict(os.environ, cc.sync.git_env(**env), clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.checkout = self.root / "repo"
        self.checkout.mkdir()
        self.machine = self.root / "machine"
        self.git("init", "--quiet")
        (self.checkout / "AGENTS.md").write_text("committed\n")
        # `setup` writes the clone's shared config; the worktree must only run `sync`.
        (self.checkout / "justfile").write_text("sync:\n    echo synced > .synced\nsetup:\n    git config core.hooksPath .githooks\n")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "start")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.checkout), *args], check=True, capture_output=True, text=True).stdout

    def leftovers(self):
        """Worktrees git still lists besides the checkout, and temporary folders beside it."""
        listed = [line for line in self.git("worktree", "list", "--porcelain").splitlines() if line.startswith("worktree ")]
        return listed[1:], sorted(p.name for p in self.root.glob("repo-context-check-*"))

    def test_the_worktree_holds_the_last_commit_with_the_harness_files_generated(self):
        # The in-place run covers uncommitted edits; the worktree is what a fresh worktree of committed work loads.
        (self.checkout / "AGENTS.md").write_text("uncommitted\n")
        with cc.temporary_worktree(self.checkout, self.machine) as worktree:
            self.assertEqual((worktree / "AGENTS.md").read_text(), "committed\n")
            self.assertEqual((worktree / ".synced").read_text().strip(), "synced")

    def test_the_worktree_is_synced_with_the_checks_per_machine_folder_never_the_developers(self):
        # The sync reads the notes' size and the checkout hook runs the sync too; neither may see the developer's.
        (self.checkout / "justfile").write_text('sync:\n    echo "$YOURTERMS_HOME" > .synced\n')
        self.git("commit", "--quiet", "-am", "a sync that records the folder")
        hook = self.checkout / ".git/hooks/post-checkout"
        hook.write_text('#!/bin/sh\necho "$YOURTERMS_HOME" > .hooked\n')
        hook.chmod(0o755)
        with mock.patch.dict(os.environ, {"YOURTERMS_HOME": "/srv/developer"}), \
                cc.temporary_worktree(self.checkout, self.machine) as worktree:
            self.assertEqual((worktree / ".synced").read_text().strip(), str(self.machine))
            self.assertEqual((worktree / ".hooked").read_text().strip(), str(self.machine))

    def test_no_file_of_the_checkout_reaches_the_repository_object_store(self):
        # A personal or uncommitted file written as a git object stays recoverable after the run.
        (self.checkout / "notes.md").write_text("untracked and personal\n")
        before = self.git("count-objects", "-v")
        with cc.temporary_worktree(self.checkout, self.machine):
            pass
        self.assertEqual(self.git("count-objects", "-v"), before)

    def test_the_shared_git_config_is_unchanged_after_a_run(self):
        # Every worktree of the clone reads this config; `just setup` would set core.hooksPath in it.
        config = self.checkout / ".git/config"
        before = config.read_bytes()
        with cc.temporary_worktree(self.checkout, self.machine):
            pass
        self.assertEqual(config.read_bytes(), before)

    def test_the_worktree_is_removed_when_the_check_fails_inside_it(self):
        with self.assertRaises(RuntimeError), cc.temporary_worktree(self.checkout, self.machine):
            raise RuntimeError("a harness run failed")
        self.assertEqual(self.leftovers(), ([], []))

    def test_the_worktree_is_removed_when_generating_its_files_fails(self):
        (self.checkout / "justfile").write_text("sync:\n    exit 1\n")
        self.git("commit", "--quiet", "-am", "a sync that fails")
        with self.assertRaises(subprocess.CalledProcessError), cc.temporary_worktree(self.checkout, self.machine):
            pass
        self.assertEqual(self.leftovers(), ([], []))

    def test_no_folder_is_left_when_git_cannot_add_the_worktree(self):
        self.git("update-ref", "-d", "HEAD")  # no commit to check out
        with self.assertRaises(subprocess.CalledProcessError), cc.temporary_worktree(self.checkout, self.machine):
            pass
        self.assertEqual(sorted(p.name for p in self.root.glob("repo-context-check-*")), [])

    def test_under_a_git_hook_the_worktree_is_of_the_named_checkout_and_the_hook_index_is_untouched(self):
        # Git's GIT_DIR overrides `-C`, and its GIT_INDEX_FILE would take the worktree's checkout.
        (self.root / "hook").mkdir()
        hook_env, state = hook_repository(self.root / "hook")
        before = state()
        with mock.patch.dict(os.environ, hook_env), cc.temporary_worktree(self.checkout, self.machine) as worktree:
            self.assertEqual((worktree / "AGENTS.md").read_text(), "committed\n")
            self.assertEqual((worktree / ".synced").read_text().strip(), "synced")
        self.assertEqual(state(), before)
        self.assertEqual(self.leftovers(), ([], []))

    def test_the_worktree_sits_beside_the_checkout_so_sibling_paths_resolve(self):
        # A justfile that imports `../shared/justfile` must find it from the worktree as from the checkout.
        (self.root / "shared").mkdir()
        (self.root / "shared/justfile").write_text("sync:\n")
        with cc.temporary_worktree(self.checkout, self.machine) as worktree:
            self.assertTrue((worktree / "../shared/justfile").is_file())


class UnderAGitHook(unittest.TestCase):
    def test_the_worktree_fixtures_leave_the_hook_repository_alone(self):
        # Run from a git hook, the fixtures' own git commands must not commit to or reset its branch.
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        hook_env, state = hook_repository(Path(tmp.name))
        before = state()
        with mock.patch.dict(os.environ, hook_env):
            result = unittest.TextTestRunner(stream=io.StringIO()).run(unittest.defaultTestLoader.loadTestsFromTestCase(Worktree))
        self.assertTrue(result.wasSuccessful(), result.failures + result.errors)
        self.assertEqual(state(), before)


class Missing(unittest.TestCase):
    def test_marker_escaped_in_the_json_body_is_found(self):
        body = json.dumps({"system": [{"type": "text", "text": 'Intro\nHe said "café" twice.\nEnd'}]}).encode()
        self.assertIn("\\u00e9", body.decode())
        self.assertEqual(cc.missing({"AGENTS.md": ['He said "café" twice.']}, cc.request_text([body])), [])

    def test_marker_in_a_later_request_counts(self):
        # opencode's first request is a title call without the instructions.
        title = json.dumps({"input": [{"content": "Generate a title"}]}).encode()
        main = json.dumps({"instructions": "First rule."}).encode()
        self.assertEqual(cc.missing({"AGENTS.md": ["First rule."]}, cc.request_text([title, main])), [])

    def test_a_cut_off_file_is_reported_with_the_first_missing_line(self):
        text = cc.request_text([json.dumps({"input": "# Project\nFirst rule."}).encode()])
        self.assertEqual(
            cc.missing({"AGENTS.md": LINES}, text),
            ["AGENTS.md: 1 of 3 lines missing, first: '- Read `x/AGENTS.md` first.'"],
        )

    def test_a_body_that_is_not_json_is_searched_as_text(self):
        self.assertEqual(cc.missing({"f": ["marker"]}, cc.request_text([b"plain marker text"])), [])


class Report(unittest.TestCase):
    def test_a_failure_fails_the_run_and_lists_each_missing_file(self):
        text, code = cc.report(
            [
                ("claude", "main checkout", "pass", "3 files"),
                ("codex", "linked worktree", "FAIL", "AGENTS.md: 2 of 9 lines missing\nskill/SKILL.md: its marker missing"),
            ]
        )
        self.assertEqual(code, 1)
        self.assertIn("    skill/SKILL.md: its marker missing", text.splitlines())
        self.assertEqual(text.splitlines()[-1], "context-check: 1 passed, 1 failed")

    def test_harnesses_not_checked_are_named_but_do_not_fail_the_run(self):
        text, code = cc.report(
            [
                ("claude", "main checkout", "pass", "3 files"),
                ("opencode", "main checkout", "not checked", "`opencode` is not on PATH"),
                ("gemini", "every place", "not checked", "not configured"),
            ]
        )
        self.assertEqual(code, 0)
        self.assertEqual(text.splitlines()[-1], "context-check: 1 passed, 0 failed; not checked: gemini, opencode")


if __name__ == "__main__":
    unittest.main()
