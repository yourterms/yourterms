"""The one-command installer, bootstrap.sh, run as `curl … | sh` runs it, with the script on sh's
standard input, against releases a local server offers as GitHub would, signed with the test's own
keys. Its copy here differs from the file only in where it asks (that server), which keys it trusts
(the test's) and where it looks for an installed host (a temporary folder). sudo is a stand-in that
records what it was asked to run as root and runs nothing; the machine test runs the real one
(machine_test.py)."""

import hashlib
import http.server
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

if sys.platform != "linux" or not shutil.which("ssh-keygen"):
    raise unittest.SkipTest("the agent host installs on Linux, and the test signs with ssh-keygen")

HERE = Path(__file__).resolve().parent
SCRIPT = (HERE / "bootstrap.sh").read_text()
API = "https://api.github.com/repos/yourterms/yourterms/releases"
DOWNLOADS = "https://github.com/yourterms/yourterms/releases/download"
URL = "https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh"
# The machine's tools the script runs, from this machine; the host's own (Docker, gVisor, nftables,
# iproute2, systemd) are stand-ins that only need to be there, and sudo one that records.
TOOLS = ("sh", "curl", "python3", "ssh-keygen", "sha256sum", "tar", "gzip", "mktemp", "rm", "cat", "grep", "uname", "id")
HOST_TOOLS = ("docker", "runsc", "nft", "ip", "systemctl")
SUDO = '#!/bin/sh\nprintf \'%s\\n\' "$*" >>"$SUDO_LOG"\nfor arg; do [ -f "$arg/install.sh" ] && cat "$arg/install.sh" >>"$SUDO_LOG"; done\nexit 0\n'


class Server(http.server.ThreadingHTTPServer):
    """Answers each path in `files`, query included, and 404 otherwise; keeps every path asked."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.asked: list[str] = []
        server = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                server.asked.append(self.path)
                body = server.files.get(self.path)
                self.send_response(200 if body is not None else 404)
                self.end_headers()
                self.wfile.write(body if body is not None else b"Not Found")

            def log_message(self, *args):
                pass

        super().__init__(("127.0.0.1", 0), Handler)


class Bootstrap(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.server = Server()
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.keys = {name: self.key(name) for name in ("latest", "stable", "stranger")}
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        for tool in TOOLS:
            (self.bin / tool).symlink_to(shutil.which(tool))
        for tool in HOST_TOOLS:
            self.standin(tool, "#!/bin/sh\nexit 0\n")
        self.standin("sudo", SUDO)
        self.installed = self.dir / "opt"
        self.script = self.copy()

    def key(self, name: str) -> Path:
        key = self.dir / f"{name}-key"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
        return key

    def standin(self, name: str, body: str) -> None:
        (self.bin / name).write_text(body)
        (self.bin / name).chmod(0o755)

    def copy(self) -> str:
        """The script with this test's server, keys and installed folder in place of the real ones."""
        base = f"http://127.0.0.1:{self.server.server_address[1]}"
        signers = "".join(
            f'yourterms-{channel} namespaces="yourterms-{channel}" {(self.dir / f"{channel}-key.pub").read_text()}'
            for channel in ("latest", "stable")
        )
        lines = SCRIPT.splitlines(keepends=True)
        signed = [n for n, line in enumerate(lines) if line.startswith("yourterms-") and " namespaces=" in line]
        self.assertEqual(len(signed), 2, "the script to list one latest and one stable key")
        text = "".join(lines[: signed[0]]) + signers + "".join(lines[signed[-1] + 1 :])
        for real, ours in ((API, f"{base}/api"), (DOWNLOADS, f"{base}/download"), ("installed=/opt/yourterms\n", f"installed={self.installed}\n")):
            self.assertEqual(text.count(real), 1, f"the script to name {real!r} once")
            text = text.replace(real, ours)
        return text

    def publish(self, version: str, *, sig: str | None = "latest", notes: str | None = None, archive: bytes | None = None, listed: str | None = None) -> None:
        """Offers `version` on both channels' addresses: SHA256SUMS naming its archive (`listed`'s
        bytes if given), SHA256SUMS.sig signed by the key `sig` in the Latest namespace, and a
        Stable signature in its notes by the key `notes`, as promotion writes it, in CRLF lines as
        GitHub may return them. The archive served is `archive` if given."""
        name = f"yourterms-host-{version}-linux-x64"
        packed = io.BytesIO()
        with tarfile.open(fileobj=packed, mode="w:gz") as tar:
            body = f"# the installer of {version}\n".encode()
            info = tarfile.TarInfo(f"{name}/install.sh")
            info.size, info.mode = len(body), 0o755
            tar.addfile(info, io.BytesIO(body))
        real = packed.getvalue()
        sums = self.dir / f"SHA256SUMS-{version}"
        sums.write_text(f"{hashlib.sha256(listed.encode() if listed else real).hexdigest()}  {name}.tar.gz\n")
        tag, download = f"v{version}", f"/download/v{version}"
        self.server.files[f"{download}/SHA256SUMS"] = sums.read_bytes()
        self.server.files[f"{download}/{name}.tar.gz"] = archive if archive is not None else real
        if sig:
            self.server.files[f"{download}/SHA256SUMS.sig"] = self.sign(sums, sig, "yourterms-latest")
        body = "### Fixed\r\n\r\n- Something.\r\n"
        if notes:
            block = self.sign(sums, notes, "yourterms-stable").decode().strip().replace("\n", "\r\n")
            body += f"\r\n### Stable signature\r\n\r\n```\r\n{block}\r\n```\r\n"
        release = {"tag_name": tag, "body": body, "prerelease": True}
        self.server.files["/api?per_page=1"] = json.dumps([release]).encode()
        if notes:
            self.server.files["/api/latest"] = json.dumps(release).encode()

    def sign(self, file: Path, key: str, namespace: str) -> bytes:
        signature = file.with_name(f"{file.name}.sig")
        signature.unlink(missing_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", self.keys[key], "-n", namespace, file], check=True)
        return signature.read_bytes()

    def run_script(self, text: str | None = None, channel: str | None = None) -> subprocess.CompletedProcess:
        (self.dir / "tmp").mkdir(exist_ok=True)
        env = {"PATH": str(self.bin), "HOME": str(self.dir), "TMPDIR": str(self.dir / "tmp"), "SUDO_LOG": str(self.dir / "sudo.log")}
        if channel:
            env["YOURTERMS_CHANNEL"] = channel
        return subprocess.run(["sh"], input=self.script if text is None else text, env=env, capture_output=True, text=True, timeout=20)

    def as_root(self) -> str:
        """What the script asked sudo to run, or "" when it asked for nothing."""
        log = self.dir / "sudo.log"
        return log.read_text() if log.exists() else ""

    def test_latest_runs_the_installer_of_the_newest_release_once_its_list_and_archive_pass(self):
        self.publish("2000.1.2")
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("The list of v2000.1.2's files carries a good latest signature.", result.stdout)
        self.assertIn(" install latest ", self.as_root())
        self.assertIn("# the installer of 2000.1.2\n", self.as_root())
        self.assertEqual(list((self.dir / "tmp").iterdir()), [], "the temporary folder removed")

    def test_stable_takes_a_stable_keys_signature_from_the_notes(self):
        self.publish("2000.1.2", sig=None, notes="stable")
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("carries a good stable signature", result.stdout)
        self.assertIn(" install stable ", self.as_root())
        self.assertIn("# the installer of 2000.1.2\n", self.as_root())
        self.assertNotIn("/download/v2000.1.2/SHA256SUMS.sig", self.server.asked)

    def test_a_release_its_checks_refuse_runs_nothing_as_root(self):
        cases = [  # (channel, what publish() offers, what the script must say)
            ("latest", {"sig": "stranger"}, "no latest key of YourTerms signed the list of v2000.1.2's files"),
            ("stable", {"sig": "latest", "notes": "stranger"}, "no stable key of YourTerms signed"),
            # A Latest key's signature never counts for Stable, also when it sits in the notes.
            ("stable", {"sig": None, "notes": "latest"}, "no stable key of YourTerms signed"),
            ("latest", {"archive": b"another archive"}, "yourterms-host-2000.1.2-linux-x64.tar.gz is not the file the signed list of v2000.1.2 gives"),
            ("latest", {"listed": "an archive of another release"}, "is not the file the signed list of v2000.1.2 gives"),
        ]
        for channel, offered, said in cases:
            with self.subTest(channel=channel, offered=offered):
                self.server.files.clear()
                self.publish("2000.1.2", **offered)
                result = self.run_script(channel=channel if channel == "latest" else None)
                self.assertEqual(result.returncode, 1)
                self.assertIn(said, result.stderr)
                self.assertEqual(self.as_root(), "")

    def test_no_stable_release_says_so_and_shows_the_latest_command(self):
        self.publish("2000.1.2")
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn("No release is on the Stable channel yet", result.stdout)
        self.assertIn(f"  curl -fsSL {URL} | YOURTERMS_CHANNEL=latest sh\n", result.stdout)
        self.assertEqual(self.server.asked, ["/api/latest"])
        self.assertEqual(self.as_root(), "")

    def test_a_cut_off_script_runs_nothing(self):
        # A download that stops early hands sh a prefix of the script: none may ask anything or
        # run anything as root.
        self.publish("2000.1.2")
        lines = self.script.splitlines(keepends=True)
        self.assertEqual(lines[-1], 'main "$@"\n')
        for cut in range(len(lines)):
            with self.subTest(lines=cut):
                result = self.run_script("".join(lines[:cut]), channel="latest")
                self.assertEqual((self.server.asked, self.as_root(), result.stdout), ([], "", ""))

    def test_a_missing_tool_is_named_with_its_install_commands_before_anything_is_asked(self):
        (self.bin / "docker").unlink()
        (self.bin / "runsc").unlink()
        self.publish("2000.1.2")
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 1)
        self.assertIn("  sudo apt-get update && sudo apt-get install -y docker.io curl gpg\n", result.stdout)
        self.assertIn("  sudo runsc install --runtime=runsc -- --allow-suid\n", result.stdout)
        self.assertEqual((self.server.asked, self.as_root()), ([], ""))

    def test_a_channel_it_does_not_know_stops_before_anything_is_asked(self):
        result = self.run_script(channel="beta")
        self.assertEqual(result.returncode, 1)
        self.assertIn('YOURTERMS_CHANNEL is "beta"', result.stderr)
        self.assertEqual((self.server.asked, self.as_root()), ([], ""))

    def test_where_a_host_is_installed_it_hands_over_to_its_updater_on_the_channel_given(self):
        (self.installed / "current").mkdir(parents=True)
        (self.installed / "current/VERSION").write_text("2000.1.1\n")
        self.publish("2000.1.2")
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("The agent host 2000.1.1 is installed here.", result.stdout)
        self.assertIn("exec /usr/local/sbin/yourterms-host-update --yes update latest\n", self.as_root())
        self.assertEqual(self.server.asked, [])


if __name__ == "__main__":
    unittest.main()
