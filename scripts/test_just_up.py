"""`just up` before the host runs: it refuses a Docker without an address pool for the agents'
networks, reports a Docker that does not answer as that, and installs a dependency the lockfile
added before the watched host loads, without the variable watch mode gives the host. Each test runs
the real recipe and preload in a temporary copy, with stand-ins for systemctl, docker and pnpm on
PATH and a host that imports a package only the install provides."""

import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TIMEOUT = 30
POOL = '[{"Base":"10.200.0.0/14","Size":24}]'

STANDINS = {
    # The host firewall is active.
    "systemctl": "#!/bin/sh\nexit 0\n",
    # As Docker does: an unreachable daemon prints its error, `null` on stdout, and fails.
    "docker": """#!/bin/sh
case "$1" in
info)
    if [ -n "$DOCKER_DOWN" ]; then echo "failed to connect to the docker API" >&2; echo null; exit 1; fi
    echo "$DOCKER_POOLS" ;;
esac
""",
    # Records its arguments and whether watch mode's variable reached it, then installs `dep`.
    "pnpm": """#!/bin/sh
echo "$* ${WATCH_REPORT_DEPENDENCIES-unset}" >> pnpm.log
mkdir -p node_modules/dep node_modules/.pnpm
echo '{"name":"dep","type":"module","exports":"./index.js"}' > node_modules/dep/package.json
echo 'export const name = "dep";' > node_modules/dep/index.js
cp pnpm-lock.yaml node_modules/.pnpm/lock.yaml
""",
}


@unittest.skipUnless(sys.platform == "linux", "the agent host runs on Linux only")
class Up(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        for name in ("justfile", ".nvmrc", "apps/runner/scripts/install-first.ts"):
            (self.dir / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / name, self.dir / name)
        for name in ("apps/runner/prompts", "packages/protocol/src"):
            (self.dir / name).mkdir(parents=True)
        (self.dir / "package.json").write_text('{"type":"module"}\n')
        (self.dir / "pnpm-lock.yaml").write_text("dependencies: [dep]\n")
        (self.dir / "apps/runner/src").mkdir()
        (self.dir / "apps/runner/src/main.ts").write_text(
            'import { name } from "dep";\nconsole.log("host up with", name);\n'
        )
        bin = self.dir / "bin"
        bin.mkdir()
        for name, body in STANDINS.items():
            (bin / name).write_text(body)
            (bin / name).chmod(0o755)
        self.env = {
            **os.environ,
            "PATH": f"{bin}{os.pathsep}{os.environ['PATH']}",
            "HOME": str(self.dir),
            "DOCKER_POOLS": POOL,
        }

    def up(self, **env):
        """Runs `just up` until the host prints its line, watch mode says it failed, or the recipe
        ends; returns its exit code (None while watch mode still runs) and its output."""
        process = subprocess.Popen(
            ["just", "up"],
            cwd=self.dir,
            env={**self.env, **env},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        self.addCleanup(process.stdout.close)
        output = ""
        deadline = time.monotonic() + TIMEOUT
        try:
            while (
                "host up" not in output
                and "Failed running" not in output
                and time.monotonic() < deadline
            ):
                if not select.select([process.stdout], [], [], 1)[0]:
                    continue
                line = process.stdout.readline()
                if not line:
                    return process.wait(), output
                output += line
            return None, output
        finally:
            # The watch-mode node and its host never end on their own.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()

    def installs(self):
        log = self.dir / "pnpm.log"
        return log.read_text().splitlines() if log.exists() else []

    def test_refuses_a_docker_without_an_address_pool(self):
        code, output = self.up(DOCKER_POOLS="null")
        self.assertEqual(code, 1, output)
        self.assertIn("docs/install.md#address-pools", output)
        self.assertNotIn("host up", output)

    def test_reports_a_docker_that_does_not_answer_as_that(self):
        code, output = self.up(DOCKER_DOWN="1")
        self.assertNotEqual(code, 0, output)
        self.assertIn("failed to connect to the docker API", output)
        self.assertNotIn("address pool", output)

    def test_installs_a_new_dependency_before_the_host_loads(self):
        code, output = self.up()
        self.assertIsNone(code, output)
        self.assertIn("host up with dep", output)
        self.assertEqual(self.installs(), ["install --frozen-lockfile unset"])

    def test_installs_when_the_installed_lockfile_is_older(self):
        # A merge brought a lockfile with `dep` onto a host installed from the one before it.
        installed = self.dir / "node_modules/.pnpm"
        installed.mkdir(parents=True)
        (installed / "lock.yaml").write_text("dependencies: []\n")
        code, output = self.up()
        self.assertIsNone(code, output)
        self.assertIn("host up with dep", output)
        self.assertEqual(self.installs(), ["install --frozen-lockfile unset"])

    def test_a_start_with_the_lockfile_installed_installs_nothing(self):
        self.up()
        _, output = self.up()
        self.assertIn("host up with dep", output)
        self.assertEqual(len(self.installs()), 1)


if __name__ == "__main__":
    unittest.main()
