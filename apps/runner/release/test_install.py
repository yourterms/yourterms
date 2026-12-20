"""The installer through install(), the entry point main() calls, on a temporary root with
stand-ins on PATH for the commands it runs (systemctl, docker, tailscale, nft, ip, id, useradd,
chown) and a stand-in runner that `systemctl restart` starts, answering runner/status on its socket
and TCP as the host does; time comes from a clock the test moves. The start-up check's own rules
are tested on wait_for_host, which install() calls."""

import contextlib
import io
import json
import os
import resource
import shutil
import signal
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

try:
    import fcntl  # the installer's lock, which Windows lacks
except ImportError:
    fcntl = None
# Checked before the installer is loaded, so other systems collect the suite without it.
if sys.platform != "linux" or fcntl is None:
    raise unittest.SkipTest("the agent host installs on Linux only")

import importlib.util

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("install", HERE / "install.py")
install = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(install)

# Answers runner/status on the home's socket and on loopback and $ADDRESS at the saved port, with
# its PID as its process ID; a port it cannot bind stops it, as it stops the host.
RUNNER = r"""
import json, os, socket, sys, threading
home, version, address = sys.argv[1], sys.argv[2], os.environ.get("YOURTERMS_HOST_INTERFACE")
os.makedirs(home, exist_ok=True)
port_file = os.path.join(home, "port")
port = int(open(port_file).read()) if os.path.exists(port_file) else 0
servers = []
path = os.path.join(home, "runner.sock")
if os.path.exists(path):
    os.unlink(path)
server = socket.socket(socket.AF_UNIX); server.bind(path); server.listen(); servers.append(server)
for host in ["127.0.0.1"] + ([address] if address else []):
    # Node's listen sets SO_REUSEADDR too, so a restart binds the port its last run left.
    server = socket.socket(); server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((host, port)); server.listen(); port = server.getsockname()[1]
    servers.append(server)
open(port_file, "w").write(f"{port}\n")
reply = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"processId": str(os.getpid()), "runnerVersion": version}}).encode() + b"\n"
def serve(server):
    while True:
        connection, _ = server.accept(); connection.makefile("rb").readline(); connection.sendall(reply); connection.close()
for server in servers:
    threading.Thread(target=serve, args=(server,), daemon=True).start()
open(sys.argv[3], "w").write(str(os.getpid()))
threading.Event().wait()
"""

# $S is the stand-ins' folder, $R the root. `show` reports what the test wrote in $S; `restart`
# starts the runner with the address the drop-in or the test's hand setting gives, and returns once
# it listens, or once it stopped.
SYSTEMCTL = r"""#!/bin/sh
echo "systemctl $*" >>"$S/log"
case "$1 $3" in
"show Environment") [ -e "$S/show-fails" ] && exit 1; cat "$S/environment" 2>/dev/null; exit 0 ;;
"show EnvironmentFiles") cat "$S/environment-files" 2>/dev/null; exit 0 ;;
"show MainPID") cat "$S/pid" 2>/dev/null || echo 0; exit 0 ;;
esac
[ "$1" = restart ] || exit 0
if [ -s "$S/pid" ]; then
    old=$(cat "$S/pid")
    kill "$old" 2>/dev/null
    while kill -0 "$old" 2>/dev/null; do sleep 0.01; done
fi
rm -f "$S/pid"
address=$(cat "$S/hand-address" 2>/dev/null || sed -n 's/^Environment=YOURTERMS_HOST_INTERFACE=//p' "$R/etc/systemd/system/yourterms-host.service.d/address.conf" 2>/dev/null)
YOURTERMS_HOST_INTERFACE=$address python3 "$S/runner.py" "$R/var/lib/yourterms/runner" "$(cat "$R/opt/yourterms/current/VERSION")" "$S/pid" >"$S/runner.log" 2>&1 &
runner=$!
while [ ! -s "$S/pid" ] && kill -0 "$runner" 2>/dev/null; do sleep 0.01; done
exit 0
"""

STANDINS = {
    "systemctl": SYSTEMCTL,
    "docker": "#!/bin/sh\necho \"docker $*\" >>\"$S/log\"\n[ \"$1\" = info ] && echo '{\"path\":\"/usr/bin/runsc\"}'\nexit 0\n",
    "tailscale": "#!/bin/sh\n[ -e \"$S/tailnet\" ] || exit 1\ncat \"$S/tailnet\"\n",
    "nft": "#!/bin/sh\nexit 0\n",
    "ip": "#!/bin/sh\n[ -e \"$S/no-ip\" ] && exit 127\necho '[]'\n",
    "id": "#!/bin/sh\nexit 0\n",
    "useradd": "#!/bin/sh\nexit 0\n",
    "chown": "#!/bin/sh\nexit 0\n",
}


class FakeClock:
    """Seconds that pass only when the installer sleeps, or when a test moves them."""

    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


# The units a release ships, named here rather than taken from the installer, so one it fails to lay
# down shows.
UNITS = ("yourterms-host.service", "yourterms-host-update.service", "yourterms-host-update.timer")


def release(folder: Path, version: str) -> Path:
    (folder / "app").mkdir(parents=True)
    (folder / "VERSION").write_text(f"{version}\n")
    (folder / "app/main.ts").write_text(f"version {version}\n")
    (folder / "install.py").write_text("")
    for unit in UNITS:
        (folder / unit).write_text(f"[Service]\nExecStart=/opt/yourterms/current/node {version}\n")
    return folder


class Install(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.root = self.dir / "root"
        for folder in ("run/lock", "etc/systemd/system", "var/lib"):
            (self.root / folder).mkdir(parents=True)
        self.standins = self.dir / "standins"
        self.standins.mkdir()
        for name, body in STANDINS.items():
            (self.standins / name).write_text(body)
            (self.standins / name).chmod(0o755)
        (self.standins / "runner.py").write_text(RUNNER)
        environ = {"PATH": f"{self.standins}{os.pathsep}{os.environ['PATH']}", "S": str(self.standins), "R": str(self.root)}
        patcher = mock.patch.dict(os.environ, environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.stop_runner)
        self.opt = self.root / "opt/yourterms"
        self.unit = self.root / "etc/systemd/system" / install.SERVICE
        self.address = self.root / f"etc/systemd/system/{install.SERVICE}.d/address.conf"

    def stop_runner(self):
        pid = self.standins / "pid"
        if pid.exists() and pid.read_text():
            with contextlib.suppress(ProcessLookupError):
                os.kill(int(pid.read_text()), 9)

    def write(self, name: str, text: str = ""):
        (self.standins / name).write_text(text)

    def install(self, script: Path) -> str:
        printed = io.StringIO()
        clock = FakeClock()
        with contextlib.redirect_stdout(printed):
            install.install(script, self.root, clock, clock.sleep)
        return printed.getvalue()

    def unpacked(self, version: str) -> Path:
        return release(self.dir / f"unpacked-{version}", version) / "install.py"

    def test_prints_the_tailscale_address_it_writes(self):
        self.write("tailnet", "127.0.0.2\n")
        printed = self.install(self.unpacked("1"))
        self.assertRegex(printed, r"In the app, enter this agent host's address: 127\.0\.0\.2:\d+\n")
        self.assertIn("Environment=YOURTERMS_HOST_INTERFACE=127.0.0.2\n", self.address.read_text())

    def test_a_rerun_from_the_installed_copy_keeps_the_release(self):
        # Run as opt/current/install.sh, the installer used to delete the folder it copied from.
        self.install(self.unpacked("1"))
        self.install(self.opt / "current/install.py")
        self.assertEqual((self.opt / "1/app/main.ts").read_text(), "version 1\n")
        self.assertEqual((self.opt / "current").resolve(), self.opt / "1")

    def test_a_retry_from_a_copy_an_interrupted_install_left_installs_it(self):
        # The previous installer copied to opt/.<version>.new and deleted that folder first.
        self.opt.mkdir(parents=True)
        left = release(self.opt / ".1.new", "1")
        self.install(left / "install.py")
        self.assertEqual((self.opt / "1/app/main.ts").read_text(), "version 1\n")

    def test_waits_for_the_lock_before_it_reads_its_release(self):
        # Another install switched `current` to 2 while this one, run as opt/current/install.sh,
        # waited for the lock: it installs 2 and keeps 1, not the other way round.
        self.install(self.unpacked("1"))
        release(self.opt / "2", "2")
        lock = open(self.root / "run/lock/yourterms-install", "w")
        install.fcntl.flock(lock, install.fcntl.LOCK_EX)
        errors = []
        waiting = threading.Thread(target=lambda: self.run_catching(errors, self.opt / "current/install.py"))
        waiting.start()
        self.wait_for_lock_waiter(lock)
        (self.opt / "current").unlink()
        (self.opt / "current").symlink_to(self.opt / "2")
        lock.close()
        waiting.join()
        self.assertEqual(errors, [])
        self.assertEqual((self.opt / "current").resolve(), self.opt / "2")
        self.assertEqual((self.opt / "1/app/main.ts").read_text(), "version 1\n")

    def run_catching(self, errors, script):
        try:
            self.install(script)
        except Exception as error:  # reported by the test's assertion
            errors.append(error)

    def wait_for_lock_waiter(self, lock):
        """Until the kernel lists a process blocked on the lock file (`->` in /proc/locks)."""
        inode = os.fstat(lock.fileno()).st_ino
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if any("->" in line and f":{inode} " in line for line in Path("/proc/locks").read_text().splitlines()):
                return
            time.sleep(0.005)
        self.fail("the install never waited for the lock")

    def test_an_address_set_before_is_never_overwritten(self):
        env_file = self.dir / "host.env"
        env_file.write_text("# the LAN\nYOURTERMS_HOST_INTERFACE=127.0.0.4\n")
        cases = {
            "in a drop-in": ("environment", "YOURTERMS_STACK=yourterms YOURTERMS_HOST_INTERFACE=127.0.0.4\n"),
            "in an environment file, named by a wildcard": ("environment-files", f"{self.dir}/*.env (ignore_errors=no)\n"),
        }
        for case, (name, text) in cases.items():
            with self.subTest(case):
                self.write(name, text)
                self.write("hand-address", "127.0.0.4")
                self.write("tailnet", "127.0.0.2\n")
                printed = self.install(self.unpacked(case.split()[-1]))
                self.assertRegex(printed, r"address: 127\.0\.0\.4:\d+\n")
                self.assertFalse(self.address.exists())
                (self.standins / name).unlink()

    def test_a_unit_edited_by_hand_is_the_owners(self):
        # `systemctl edit --full` writes the whole unit, address included, over the shipped one.
        self.install(self.unpacked("1"))
        edited = self.unit.read_text() + "Environment=YOURTERMS_HOST_INTERFACE=127.0.0.4\n"
        self.unit.write_text(edited)
        self.write("environment", "YOURTERMS_HOST_INTERFACE=127.0.0.4\n")
        self.write("hand-address", "127.0.0.4")
        self.write("tailnet", "127.0.0.2\n")
        self.install(self.unpacked("2"))
        self.assertEqual(self.unit.read_text(), edited)
        self.assertFalse(self.address.exists())

    def test_a_drop_in_saved_after_systemd_was_asked_stays(self):
        # Saved by hand while the installer ran, after it read systemd's settings.
        self.address.parent.mkdir(parents=True)
        self.address.write_text("[Service]\nEnvironment=YOURTERMS_HOST_INTERFACE=127.0.0.4\n")
        self.write("tailnet", "127.0.0.2\n")
        self.install(self.unpacked("1"))
        self.assertIn("127.0.0.4", self.address.read_text())

    def test_a_shipped_unit_is_replaced_by_the_new_one(self):
        self.install(self.unpacked("1"))
        self.install(self.unpacked("2"))
        self.assertIn("node 2", self.unit.read_text())

    def test_lays_down_the_updates_units_and_command_and_turns_nightly_updates_on_once(self):
        units = self.root / "etc/systemd/system"
        self.install(self.unpacked("1"))
        for unit in UNITS:
            self.assertEqual((units / unit).read_text(), (self.opt / "1" / unit).read_text())
        update = self.root / "usr/local/sbin/yourterms-host-update"
        self.assertEqual(os.readlink(update), str(self.opt / "current/app/apps/runner/src/update.ts"))

        def enabled():
            log = (self.standins / "log").read_text().splitlines()
            return [line for line in log if line.startswith("systemctl enable") and "yourterms-host-update" in line]

        # The first install turns the timer on; a later one, such as an update's or going back after
        # the owner turned it off, leaves it as it is.
        self.assertEqual(enabled(), ["systemctl enable --now yourterms-host-update.timer"])
        self.install(self.unpacked("2"))
        self.install(self.opt / "current/install.py")
        self.assertEqual(enabled(), ["systemctl enable --now yourterms-host-update.timer"])

    def test_a_timer_edited_by_hand_is_the_owners(self):
        units = self.root / "etc/systemd/system"
        self.install(self.unpacked("1"))
        timer = units / "yourterms-host-update.timer"
        timer.write_text("[Timer]\nOnCalendar=*-*-* 02:00\n")
        self.install(self.unpacked("2"))
        self.assertIn("node 2", (units / "yourterms-host-update.service").read_text())
        self.assertEqual(timer.read_text(), "[Timer]\nOnCalendar=*-*-* 02:00\n")

    def test_a_unit_whose_write_fails_keeps_its_previous_bytes(self):
        # A write cut off by a full disk once left a short unit, which every later install took for
        # the owner's edit, so neither the next install nor going back replaced it.
        copy = shutil.copyfile
        for unit in UNITS:
            with self.subTest(unit):
                live = self.root / "etc/systemd/system" / unit
                self.install(self.unpacked(f"{unit}-1"))
                before = live.read_bytes()

                # The disk is full only for the write of this unit in systemd's folder.
                def full_disk(source, target, unit=unit, live=live, **options):
                    if Path(target).parent != live.parent or unit not in Path(target).name:
                        return copy(source, target, **options)
                    limit = resource.getrlimit(resource.RLIMIT_FSIZE)
                    handler = signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
                    resource.setrlimit(resource.RLIMIT_FSIZE, (0, limit[1]))
                    try:
                        return copy(source, target, **options)
                    finally:
                        resource.setrlimit(resource.RLIMIT_FSIZE, limit)
                        signal.signal(signal.SIGXFSZ, handler)

                with mock.patch.object(install.shutil, "copyfile", full_disk), self.assertRaises(OSError):
                    self.install(self.unpacked(f"{unit}-2"))
                self.assertEqual(live.read_bytes(), before)
                self.assertTrue(install.unit_is_ours(live, self.opt))

    def test_settings_systemd_does_not_report_stop_it_before_any_change(self):
        self.write("show-fails")
        self.write("tailnet", "127.0.0.2\n")
        with self.assertRaisesRegex(install.Stop, "systemctl show yourterms-host"):
            self.install(self.unpacked("1"))
        self.assertFalse(self.opt.exists())
        self.assertFalse(self.address.exists())

    def test_without_ip_it_stops_before_any_change(self):
        self.write("no-ip")
        with self.assertRaisesRegex(install.Stop, "iproute2"):
            self.install(self.unpacked("1"))
        self.assertFalse(self.opt.exists())
        self.assertNotIn("docker build", (self.standins / "log").read_text() if (self.standins / "log").exists() else "")

    def test_without_tailscale_it_says_it_answers_on_the_machine_only(self):
        printed = self.install(self.unpacked("1"))
        self.assertRegex(printed, r"It answers on this machine only \(127\.0\.0\.1:\d+\)")
        self.assertFalse(self.address.exists())


class Runner:
    """A stand-in runner answering runner/status at once, on a Unix socket or loopback TCP."""

    def __init__(self, family, address, process_id="p1", version="2027.1.3"):
        self.server = socket.socket(family)
        self.server.bind(address)
        self.server.listen()
        self.reply = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"processId": process_id, "runnerVersion": version}}).encode() + b"\n"
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                connection, _ = self.server.accept()
            except OSError:
                return
            connection.makefile("rb").readline()
            connection.sendall(self.reply)
            connection.close()


class WaitForHost(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.socket = self.dir / "runner.sock"
        self.clock = FakeClock()

    def runner(self, family, address, **options):
        runner = Runner(family, address, **options)
        self.addCleanup(runner.server.close)
        return runner.server.getsockname()

    def wait(self, where, version="2027.1.3"):
        return install.wait_for_host(self.socket, lambda _: where, version, 30, self.clock, self.clock.sleep)

    def test_the_service_answering_at_its_address_passes(self):
        self.runner(socket.AF_UNIX, str(self.socket))
        where = self.runner(socket.AF_INET, ("127.0.0.1", 0))
        self.assertEqual(self.wait(where), where)

    def test_another_runner_on_the_port_fails_after_the_whole_wait(self):
        # Such as a development host that took the saved port while the service was stopped.
        self.runner(socket.AF_UNIX, str(self.socket), process_id="installed")
        where = self.runner(socket.AF_INET, ("127.0.0.1", 0), process_id="development")
        self.assertIsNone(self.wait(where))
        self.assertEqual(self.clock.now, 30)

    def test_a_service_of_another_version_fails(self):
        self.runner(socket.AF_UNIX, str(self.socket), version="2027.1.2")
        where = self.runner(socket.AF_INET, ("127.0.0.1", 0), version="2027.1.2")
        self.assertIsNone(self.wait(where))

    def test_an_answer_after_the_deadline_fails(self):
        # Finding the address took the whole 30 seconds, as a systemctl that hangs can.
        self.runner(socket.AF_UNIX, str(self.socket))
        where = self.runner(socket.AF_INET, ("127.0.0.1", 0))

        def slow(_timeout):
            self.clock.now += 31
            return where

        self.assertIsNone(install.wait_for_host(self.socket, slow, "2027.1.3", 30, self.clock, self.clock.sleep))


if __name__ == "__main__":
    unittest.main()
