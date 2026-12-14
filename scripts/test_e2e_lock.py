"""The end-to-end lock of e2e-lock.py: runs of a clone's primary checkout and its linked worktree
take turns, also while a cancelled suite's workers tear down, and a run that waits too long gives
up without starting its suite."""

import importlib.util
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "e2e-lock.py"
_sync_spec = importlib.util.spec_from_file_location("sync_agents", HERE / "sync-agents.py")
sync = importlib.util.module_from_spec(_sync_spec)
_sync_spec.loader.exec_module(sync)
TIMEOUT = 20

# A stand-in for a suite whose teardown happens in a grandchild, as Playwright's runner and its
# workers: the immediate child starts a worker and dies of SIGTERM at once. The worker prints
# `ready` and whether the other suite had ended by then (its file `<other>.ended` exists), prints
# `term` when sent SIGTERM, and ends, leaving `<name>.ended`, once its standard input says
# `release`.
WORKER = """
import os, signal, sys
name, other = sys.argv[1], sys.argv[2]
signal.signal(signal.SIGTERM, lambda *_: print("term", flush=True))
print("ready", os.path.exists(other + ".ended"), flush=True)
sys.stdin.readline()
open(name + ".ended", "w").close()
"""
SUITE = f"""
import subprocess, sys
subprocess.run([sys.executable, "-c", {WORKER!r}, *sys.argv[1:]])
"""


@unittest.skipUnless(sys.platform == "linux", "the lock is taken on Linux only")
class TakesTurns(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.folder)
        # Git without the developer's configuration, such as commit signing, or a hook's repository.
        self.env = {
            **sync.git_env(),
            "HOME": str(self.folder),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        self.primary = self.folder / "primary"
        self.linked = self.folder / "linked"
        self.git("init", "-q", str(self.primary))
        self.git("-C", str(self.primary), "-c", "user.name=t", "-c", "user.email=t@example.com",
                 "commit", "-q", "--allow-empty", "-m", "start")
        self.git("-C", str(self.primary), "worktree", "add", "-q", str(self.linked))

    def git(self, *args: str) -> None:
        subprocess.run(["git", *args], env=self.env, check=True)

    def run_suite(self, checkout: Path, name: str, other: str, **env: str) -> subprocess.Popen:
        run = subprocess.Popen(
            [sys.executable, str(SCRIPT), sys.executable, "-c", SUITE,
             str(self.folder / name), str(self.folder / other)],
            cwd=checkout, env={**self.env, **env}, text=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        # Closes its pipes, which lets a worker still waiting end, and waits for it.
        self.addCleanup(run.__exit__, None, None, None)
        return run

    def line(self, stream) -> str:
        ready, _, _ = select.select([stream], [], [], TIMEOUT)
        self.assertTrue(ready, "no line came")
        return stream.readline()

    def release(self, run: subprocess.Popen) -> None:
        run.stdin.write("release\n")
        run.stdin.flush()

    def test_a_run_in_the_linked_worktree_waits_until_the_primary_checkout_s_run_exits(self):
        first = self.run_suite(self.primary, "a", "b")
        self.assertEqual(self.line(first.stdout), "ready False\n")
        second = self.run_suite(self.linked, "b", "a")
        self.assertEqual(self.line(second.stderr), "e2e: waiting for another worktree's run to end\n")
        self.release(first)
        self.assertEqual(first.wait(TIMEOUT), 0)
        self.assertEqual(self.line(second.stdout), "ready True\n")
        self.release(second)
        self.assertEqual(second.wait(TIMEOUT), 0)

    def test_a_cancelled_run_keeps_the_lock_until_its_workers_have_exited(self):
        first = self.run_suite(self.primary, "a", "b")
        self.assertEqual(self.line(first.stdout), "ready False\n")
        second = self.run_suite(self.linked, "b", "a")
        self.assertEqual(self.line(second.stderr), "e2e: waiting for another worktree's run to end\n")
        first.send_signal(signal.SIGTERM)
        self.assertEqual(self.line(first.stdout), "term\n")
        # The immediate child has died; the worker still tears down, and the lock waits for it.
        self.assertEqual(self.line(first.stderr), "e2e: waiting for the run's processes to exit\n")
        self.release(first)
        self.assertEqual(first.wait(TIMEOUT), 128 + signal.SIGTERM)
        self.assertEqual(self.line(second.stdout), "ready True\n")
        self.release(second)
        self.assertEqual(second.wait(TIMEOUT), 0)

    def test_a_run_that_waits_past_its_limit_gives_up_without_starting_its_suite(self):
        first = self.run_suite(self.primary, "a", "b")
        self.assertEqual(self.line(first.stdout), "ready False\n")
        second = self.run_suite(self.linked, "b", "a", E2E_LOCK_WAIT_SECONDS="0.5")
        out, err = second.communicate(timeout=TIMEOUT)
        self.assertEqual(second.returncode, 1)
        self.assertEqual(out, "")
        self.assertEqual(err, "e2e: waiting for another worktree's run to end\n"
                              "e2e: gave up after 0.5 s waiting for another worktree's run; it may hang\n")
        self.release(first)
        self.assertEqual(first.wait(TIMEOUT), 0)


if __name__ == "__main__":
    unittest.main()
