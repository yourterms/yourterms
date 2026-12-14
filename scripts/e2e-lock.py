#!/usr/bin/env python3
"""Run a command while holding the end-to-end lock of this clone (`just e2e`).

  python3 scripts/e2e-lock.py <command> [<argument>...]

On Linux, runs of the clone's worktrees take turns: several suites side by side slowed each
other's windows past the flows' time limits. The lock is `e2e.lock` in the clone's git folder,
which its worktrees share; a run waits for it up to 15 minutes (`E2E_LOCK_WAIT_SECONDS` sets
another limit), then gives up without running the command. The command runs in a process group of
its own: Ctrl+C or a SIGTERM to this script goes to that group once, and the lock stays held until
every process of the group has exited, so the next run cannot start while a cancelled suite's
workers still tear down. Elsewhere the command just runs. Exits with the command's status.
"""

import importlib.util
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

_spec = importlib.util.spec_from_file_location("sync_agents", Path(__file__).with_name("sync-agents.py"))
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)


def lock_path() -> str:
    folder = subprocess.run(
        ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
        env=sync.git_env(), check=True, capture_output=True, text=True,
    ).stdout.strip()
    return os.path.join(folder, "e2e.lock")


def take(fd: int, wait: float) -> bool:
    """Takes the lock on `fd`, waiting up to `wait` seconds; False when the wait ran out."""
    import fcntl

    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        pass
    print("e2e: waiting for another worktree's run to end", file=sys.stderr, flush=True)
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        time.sleep(0.2)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            pass
    return False


def group_alive(group: int) -> bool:
    try:
        os.killpg(group, 0)
        return True
    except ProcessLookupError:
        return False


def main(command: list[str]) -> int:
    if not command:
        print("usage: e2e-lock.py <command> [<argument>...]", file=sys.stderr)
        return 2
    if sys.platform != "linux":
        return subprocess.run(command).returncode
    wait = float(os.environ.get("E2E_LOCK_WAIT_SECONDS", 15 * 60))
    try:
        # Not inherited by the command (Python's default), so only this process holds the lock.
        fd = os.open(lock_path(), os.O_RDWR | os.O_CREAT, 0o644)
    except OSError as error:
        print(f"e2e: cannot open e2e.lock in the clone's git folder: {error.strerror}", file=sys.stderr)
        return 1
    if not take(fd, wait):
        print(f"e2e: gave up after {wait:g} s waiting for another worktree's run; it may hang",
              file=sys.stderr)
        return 1
    child = subprocess.Popen(command, process_group=0)

    def forward(received: int, _frame: object) -> None:
        # As a terminal's Ctrl+C reaches every process of its group: the command's whole group.
        try:
            os.killpg(child.pid, received)
        except ProcessLookupError:
            pass  # the group has already exited

    for number in (signal.SIGINT, signal.SIGTERM):
        signal.signal(number, forward)
    status = child.wait()
    if group_alive(child.pid):
        print("e2e: waiting for the run's processes to exit", file=sys.stderr, flush=True)
        while group_alive(child.pid):
            time.sleep(0.1)
    return 128 - status if status < 0 else status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
