"""The installer's decisions, on temporary folders and local listeners: a rerun from the installed
copy keeps its release, an address set before is never overwritten, and the start-up check accepts
only the service it started, within its time."""

import importlib.util
import json
import os
import shutil
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("install", HERE / "install.py")
install = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(install)


def release(folder: Path, version: str) -> Path:
    (folder / "app").mkdir(parents=True)
    (folder / "VERSION").write_text(f"{version}\n")
    (folder / "app/main.ts").write_text(f"version {version}\n")
    return folder


class PlaceRelease(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.opt = self.dir / "opt"

    def test_a_rerun_from_the_installed_copy_keeps_the_release(self):
        # Run as opt/current/install.sh, the installer used to delete the folder it copied from.
        install.place_release(release(self.dir / "unpacked", "1"), self.opt, "1")
        here = (self.opt / "current").resolve()
        install.place_release(here, self.opt, "1")
        self.assertEqual((self.opt / "1/app/main.ts").read_text(), "version 1\n")
        self.assertEqual((self.opt / "current").resolve(), self.opt / "1")

    def test_a_release_unpacked_inside_the_folder_it_replaces_is_installed(self):
        (self.opt / "1").mkdir(parents=True)
        nested = release(self.opt / "1/yourterms-host-1-linux-x64", "1")
        install.place_release(nested, self.opt, "1")
        self.assertEqual((self.opt / "1/app/main.ts").read_text(), "version 1\n")

    def test_a_new_version_keeps_the_one_before(self):
        install.place_release(release(self.dir / "a", "1"), self.opt, "1")
        install.place_release(release(self.dir / "b", "2"), self.opt, "2")
        self.assertEqual((self.opt / "1/app/main.ts").read_text(), "version 1\n")
        self.assertEqual((self.opt / "current").resolve(), self.opt / "2")


class Address(unittest.TestCase):
    TAILNET = "100.101.102.103"

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.dropin = self.dir / "yourterms-host.service.d/address.conf"

    def env_file(self, text: str) -> str:
        """An environment file, as `systemctl show -p EnvironmentFiles --value` lists it."""
        path = self.dir / "host.env"
        path.write_text(text)
        return f"{path} (ignore_errors=no)\n"

    def test_writes_the_tailscale_address_when_nothing_sets_one(self):
        written = install.keep_or_write_address(self.dropin, 'YOURTERMS_STACK=yourterms "A=b c"', "", self.TAILNET)
        self.assertTrue(written)
        self.assertIn(f"Environment=YOURTERMS_HOST_INTERFACE={self.TAILNET}\n", self.dropin.read_text())

    def test_an_address_set_before_is_never_overwritten(self):
        cases = {
            "in the unit or a drop-in": ("YOURTERMS_STACK=yourterms YOURTERMS_HOST_INTERFACE=192.168.1.80", ""),
            "in an environment file": ("YOURTERMS_STACK=yourterms", self.env_file("# the LAN\nYOURTERMS_HOST_INTERFACE=192.168.1.80\n")),
        }
        for case, (environment, files) in cases.items():
            with self.subTest(case):
                self.assertFalse(install.keep_or_write_address(self.dropin, environment, files, self.TAILNET))
                self.assertFalse(self.dropin.exists())

    def test_its_own_drop_in_is_kept_as_it_is(self):
        self.dropin.parent.mkdir()
        self.dropin.write_text("[Service]\nEnvironment=YOURTERMS_HOST_INTERFACE=100.64.0.9\n")
        self.assertFalse(install.keep_or_write_address(self.dropin, "", "", self.TAILNET))
        self.assertIn("100.64.0.9", self.dropin.read_text())

    def test_a_commented_out_address_sets_none(self):
        files = self.env_file("#YOURTERMS_HOST_INTERFACE=192.168.1.80\n; YOURTERMS_HOST_INTERFACE=10.0.0.1\n")
        self.assertTrue(install.keep_or_write_address(self.dropin, "", files, self.TAILNET))

    def test_without_tailscale_nothing_is_written(self):
        self.assertFalse(install.keep_or_write_address(self.dropin, "", "", None))
        self.assertFalse(self.dropin.exists())


class Runner:
    """A stand-in runner answering runner/status, as the real one does, with its process ID and
    version, on a Unix socket or loopback TCP; `silent` accepts and never answers."""

    def __init__(self, family, address, process_id="p1", version="2027.1.3", silent=False):
        self.server = socket.socket(family)
        self.server.bind(address)
        self.server.listen()
        self.reply = {"jsonrpc": "2.0", "id": 1, "result": {"processId": process_id, "runnerVersion": version}}
        self.silent = silent
        self.held = []
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                connection, _ = self.server.accept()
            except OSError:
                return
            self.held.append(connection)
            if not self.silent:
                connection.makefile("rb").readline()
                connection.sendall(json.dumps(self.reply).encode() + b"\n")

    def close(self):
        self.server.close()
        for connection in self.held:
            connection.close()


class WaitForHost(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.socket = self.dir / "runner.sock"

    def runner(self, family, address, **options):
        runner = Runner(family, address, **options)
        self.addCleanup(runner.close)
        return runner

    def tcp(self, **options):
        runner = self.runner(socket.AF_INET, ("127.0.0.1", 0), **options)
        return runner.server.getsockname()

    def test_the_service_answering_at_its_address_passes(self):
        self.runner(socket.AF_UNIX, str(self.socket))
        where = self.tcp()
        self.assertEqual(install.wait_for_host(self.socket, lambda: where, "2027.1.3", 5), where)

    def test_another_runner_on_the_port_fails(self):
        # Such as a development host that took the saved port while the service was stopped.
        self.runner(socket.AF_UNIX, str(self.socket), process_id="installed")
        where = self.tcp(process_id="development")
        self.assertIsNone(install.wait_for_host(self.socket, lambda: where, "2027.1.3", 1))

    def test_a_service_of_another_version_fails(self):
        self.runner(socket.AF_UNIX, str(self.socket), version="2027.1.2")
        where = self.tcp(version="2027.1.2")
        self.assertIsNone(install.wait_for_host(self.socket, lambda: where, "2027.1.3", 1))

    def test_the_wait_ends_on_time_when_nothing_answers(self):
        # Each try used to wait up to 5 seconds on its own, so 30 tries took minutes.
        self.runner(socket.AF_UNIX, str(self.socket), silent=True)
        where = self.tcp(silent=True)
        started = time.monotonic()
        self.assertIsNone(install.wait_for_host(self.socket, lambda: where, "2027.1.3", 1))
        self.assertLess(time.monotonic() - started, 1.5)


if __name__ == "__main__":
    unittest.main()
