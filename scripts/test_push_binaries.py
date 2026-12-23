"""Exercise the shared pre-push hook against a local bare remote."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

MIB = 1024 * 1024
HOOKS = Path(__file__).resolve().parents[1] / ".githooks"


class PushBinaries(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / "repo"
        self.repo.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(HOME=tmp.name, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        self.git("init", "-q", "-b", "main")
        self.git("init", "-q", "--bare", "../remote")
        self.git("remote", "add", "origin", "../remote")

    def git(self, *args, check=True):
        return subprocess.run(["git", "-c", "user.name=Tester", "-c", "user.email=t@example.com", *args],
                              cwd=self.repo, env=self.env, capture_output=True, text=True, check=check)

    def push(self, *refs, check=True):
        return self.git("-c", f"core.hooksPath={HOOKS}", "push", "origin", *refs, check=check)

    def test_counts_intermediate_versions_across_refs_even_when_removed(self):
        self.git("commit", "--allow-empty", "-qm", "base")
        self.git("switch", "-qc", "draft")
        image = self.repo / "first"
        image.write_bytes(b"\0" * (6 * MIB))
        self.git("add", ".")
        self.git("commit", "-qm", "first")
        self.git("switch", "-q", "main")
        image.write_bytes(b"\0" * (5 * MIB))
        self.git("add", ".")
        self.git("commit", "-qm", "second")
        self.git("rm", "first")
        self.git("commit", "-qm", "remove")
        result = self.push("main", "draft", check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("10 MiB", result.stdout + result.stderr)
        self.assertEqual(self.git("ls-remote", "origin").stdout, "")

    def test_excludes_remote_history_text_and_duplicate_content(self):
        image = b"\0" * (6 * MIB)
        (self.repo / "old").write_bytes(image)
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.push("main")
        self.git("switch", "-qc", "feature")
        (self.repo / "text").write_bytes(b"a" * (6 * MIB))
        (self.repo / "one").write_bytes(image + b"x")
        (self.repo / "two").write_bytes(image + b"x")
        self.git("add", ".")
        self.git("commit", "-qm", "new")
        result = self.push("feature")
        self.assertIn("over 1 MiB", result.stdout + result.stderr)
        self.assertIn("Over 5 MiB", result.stdout + result.stderr)
        self.push(":feature")

    def test_ci_counts_separate_pushes_against_the_base(self):
        image = self.repo / "image"
        image.write_bytes(b"\0" * (6 * MIB))
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.git("branch", "base")
        image.write_bytes(b"\0" * (5 * MIB))
        self.git("commit", "-qam", "first")
        command = [sys.executable, Path(__file__).with_name("push-binaries.py"), "--ci", "base"]
        result = subprocess.run(command, cwd=self.repo, env=self.env, check=True, capture_output=True, text=True)
        self.assertNotIn("Over 5 MiB", result.stdout)
        image.write_bytes(b"\0" * (5 * MIB + 1))
        self.git("commit", "-qam", "second")
        result = subprocess.run(command, cwd=self.repo, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 3)
        self.assertIn("Over 10 MiB", result.stdout)

    def test_restoring_a_deleted_binary_does_not_add_it_again(self):
        image = self.repo / "image"
        image.write_bytes(b"\0" * (10 * MIB + 1))
        self.git("add", ".")
        self.git("commit", "-qm", "original")
        self.git("rm", "image")
        self.git("commit", "-qm", "remove")
        self.git("push", "origin", "main")
        self.git("restore", "--source=HEAD~1", "--staged", "--worktree", "image")
        self.git("commit", "-qm", "restore")
        result = self.push("main", check=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        command = [sys.executable, Path(__file__).with_name("push-binaries.py"), "--ci", "HEAD~1"]
        result = subprocess.run(command, cwd=self.repo, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(result.stdout, "")
