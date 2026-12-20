"""The one-command installer, bootstrap.sh, run as `curl … | sh` runs it, with the script on sh's
standard input, against releases a local server offers as GitHub would, signed with the test's own
keys. Its copy here differs from the file only in the values main() starts with: where it asks (that
server), which keys it trusts (the test's) and the system paths it uses (a temporary folder, so no
test reaches the machine's host, its channel or its updater). The machine's identity is stand-ins
too: `id` reports an ordinary user and `uname` Linux on x64, whoever and wherever the test runs.
sudo is a stand-in that notes the switch to root and runs the command as the test's user; the
machine test runs the real one (machine_test.py)."""

import hashlib
import http.server
import io
import json
import re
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
URL = "https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh"
# The machine's tools the script runs, from this machine; the host's own (Docker, gVisor, nftables,
# iproute2, systemd) are stand-ins that only need to be there, and note any call.
TOOLS = ("sh", "curl", "python3", "ssh-keygen", "sha256sum", "tar", "gzip", "mktemp", "rm", "cat", "grep", "mkdir", "sed")
HOST_TOOLS = ("docker", "runsc", "nft", "ip", "systemctl")
STANDINS = {
    "id": '#!/bin/sh\necho 1000\n',
    "uname": '#!/bin/sh\ncase $1 in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
    # It refuses, as when the password is wrong, once the test made the file $REFUSE.
    "sudo": '#!/bin/sh\n[ -e "$REFUSE" ] && exit 1\necho "switched to root" >>"$LOG"\nexec "$@"\n',
}
# What GitHub and the machine would be, in the system's place; nothing in the copy may name them.
REAL = ("api.github.com", "github.com/yourterms", "/opt/yourterms", "/etc/yourterms", "/usr/local/sbin")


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
            self.standin(tool, f'#!/bin/sh\necho "{tool} $*" >>"$LOG"\n')
        for tool, body in STANDINS.items():
            self.standin(tool, body)
        self.installed = self.dir / "opt"
        self.config = self.dir / "etc"
        self.channel = self.config / "channel"
        self.script = self.copy()

    def key(self, name: str) -> Path:
        key = self.dir / f"{name}-key"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
        return key

    def standin(self, name: str, body: str) -> None:
        (self.bin / name).write_text(body)
        (self.bin / name).chmod(0o755)

    def copy(self) -> str:
        """The script with this test's server, keys and folders in place of GitHub, the release
        keys and the machine's paths."""
        base = f"http://127.0.0.1:{self.server.server_address[1]}"
        ours = {
            "api": f"{base}/api",
            "downloads": f"{base}/download",
            "installed": self.installed,
            "config": self.config,
            "updater": self.bin / "updater",
            # The test's folder alone is the whole search path, without the sbin folders it adds.
            "PATH": "$PATH",
        }
        text = SCRIPT
        for name, value in ours.items():
            text = re.sub(rf"^\t{name}=.*$", f"\t{name}={value}", text, flags=re.M)
        signers = "".join(
            f'yourterms-{channel} namespaces="yourterms-{channel}" {(self.dir / f"{channel}-key.pub").read_text()}'
            for channel in ("latest", "stable")
        )
        text = re.sub(r"(?m)(^signers\(\) \{\n\tcat <<'EOF'\n)(?:.*\n)*?(EOF\n)", lambda found: found[1] + signers + found[2], text)
        # Whatever the script's layout, the test never asks GitHub or touches the machine's host.
        self.assertEqual([real for real in REAL if real in text], [])
        self.standin("updater", '#!/bin/sh\necho "the updater ran with $*" >>"$LOG"\n')
        return text

    def publish(self, version: str, *, sig: str | None = "latest", notes: str | None = None, archive: bytes | None = None, listed: str | None = None, installer: str = "") -> None:
        """Offers `version` on both channels' addresses: SHA256SUMS naming its archive (`listed`'s
        bytes if given), SHA256SUMS.sig signed by the key `sig` in the Latest namespace, and a
        Stable signature in its notes by the key `notes`, as promotion writes it, in CRLF lines as
        GitHub may return them. The archive served is `archive` if given; its installer notes that it
        ran, then runs `installer`."""
        name = f"yourterms-host-{version}-linux-x64"
        packed = io.BytesIO()
        with tarfile.open(fileobj=packed, mode="w:gz") as tar:
            body = f'#!/bin/sh\necho "the installer of {version} ran" >>"$LOG"\n{installer}'.encode()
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
        env = {"PATH": str(self.bin), "HOME": str(self.dir), "TMPDIR": str(self.dir / "tmp"), "LOG": str(self.dir / "log"), "REFUSE": str(self.dir / "refuse")}
        if channel:
            env["YOURTERMS_CHANNEL"] = channel
        return subprocess.run(["sh"], input=self.script if text is None else text, env=env, capture_output=True, text=True, timeout=20)

    def as_root(self) -> str:
        """What ran after the switch to root, each line noting what ran; "" when nothing did."""
        log = self.dir / "log"
        return log.read_text() if log.exists() else ""

    def channel_file(self) -> str | None:
        return self.channel.read_text() if self.channel.exists() else None

    def test_latest_runs_the_installer_of_the_newest_release_once_its_list_and_archive_pass(self):
        self.publish("2000.1.2")
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("The list of v2000.1.2's files carries a good latest signature.", result.stdout)
        self.assertEqual(self.as_root(), "switched to root\nswitched to root\nthe installer of 2000.1.2 ran\n")
        self.assertEqual(self.channel_file(), "latest\n")
        self.assertEqual(list((self.dir / "tmp").iterdir()), [], "the temporary folder removed")

    def test_a_first_install_leaves_nightly_updates_off_and_prints_the_line_that_turns_them_on(self):
        # Nightly updates are the owner's choice; the command only shows how to make it.
        self.publish("2000.1.2")
        result = self.run_script(channel="latest")
        self.assertIn("\n  sudo systemctl enable --now yourterms-host-update.timer\n", result.stdout)
        self.assertIn("without asking", result.stdout)
        self.assertEqual(self.as_root(), "switched to root\nswitched to root\nthe installer of 2000.1.2 ran\n")

    def test_stable_takes_a_stable_keys_signature_from_the_notes(self):
        self.publish("2000.1.2", sig=None, notes="stable")
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("carries a good stable signature", result.stdout)
        self.assertEqual(self.as_root(), "switched to root\nswitched to root\nthe installer of 2000.1.2 ran\n")
        self.assertEqual(self.channel_file(), "stable\n")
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
                self.assertEqual((self.as_root(), self.channel_file()), ("", None))

    def test_no_stable_release_says_so_and_shows_the_latest_command(self):
        self.publish("2000.1.2")
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn("No release is on the Stable channel yet", result.stdout)
        self.assertIn(f"  curl -fsSL {URL} | YOURTERMS_CHANNEL=latest sh\n", result.stdout)
        self.assertEqual(self.server.asked, ["/api/latest"])
        self.assertEqual(self.as_root(), "")

    def test_a_download_cut_off_before_its_last_line_runs_nothing(self):
        # A download that stops early hands sh a prefix of the script: none ending at a line
        # before the last may ask anything, print anything or run anything as root.
        self.publish("2000.1.2")
        lines = self.script.splitlines(keepends=True)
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

    def test_without_sudo_it_says_what_to_do_as_root_and_never_to_use_sudo(self):
        (self.bin / "sudo").unlink()
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 1)
        self.assertIn("this machine has no sudo", result.stderr)
        self.assertNotIn("sudo apt-get", result.stdout + result.stderr)
        self.assertEqual(self.server.asked, [])

    def test_as_root_every_command_it_prints_is_without_sudo(self):
        self.standin("id", "#!/bin/sh\necho 0\n")
        (self.bin / "sudo").unlink()
        (self.bin / "docker").unlink()
        missing = self.run_script(channel="latest")
        self.assertIn("\n  apt-get update && apt-get install -y docker.io\n", missing.stdout)
        self.assertNotIn("sudo ", missing.stdout)
        self.standin("docker", "#!/bin/sh\n")
        self.publish("2000.1.2")
        installed = self.run_script(channel="latest")
        self.assertEqual(installed.returncode, 0, installed.stderr)
        self.assertIn("\n  systemctl enable --now yourterms-host-update.timer\n", installed.stdout)
        self.assertNotIn("sudo ", installed.stdout)

    def test_an_installer_that_stops_says_the_release_may_be_in_place_and_how_to_run_it_again(self):
        # The installer can stop after it put the release in place, such as when the host does not
        # answer; then running the command again would hand over to the update instead.
        self.publish("2000.1.2", installer='echo "install: the host did not answer within 30 seconds" >&2\nexit 1\n')
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Not finished: the installer stopped", result.stderr)
        self.assertIn(f"\n  sudo {self.installed}/current/install.sh\n", result.stderr)
        self.assertNotIn("nothing was installed", result.stderr)
        self.assertNotIn("Stopped:", result.stderr)

    def test_sudo_refused_runs_no_installer_and_says_nothing_was_installed(self):
        self.publish("2000.1.2")
        (self.dir / "refuse").write_text("")
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Stopped: the latest channel could not be saved as root, so the installer did not run; nothing was installed.", result.stderr)
        self.assertEqual((self.as_root(), self.channel_file()), ("", None))

    def test_a_channel_it_does_not_know_stops_before_anything_is_asked(self):
        result = self.run_script(channel="beta")
        self.assertEqual(result.returncode, 1)
        self.assertIn('YOURTERMS_CHANNEL is "beta"', result.stderr)
        self.assertEqual((self.server.asked, self.as_root()), ([], ""))

    def installed_host(self, channel: str) -> None:
        (self.installed / "current").mkdir(parents=True)
        (self.installed / "current/VERSION").write_text("2000.1.1\n")
        self.config.mkdir()
        self.channel.write_text(channel)
        self.publish("2000.1.2")

    def test_where_a_host_is_installed_a_channel_given_switches_it_and_its_updater_takes_over(self):
        self.installed_host("stable\n")
        result = self.run_script(channel="latest")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("The agent host 2000.1.1 is installed here", result.stdout)
        self.assertIn("This host follows the latest channel from now on", result.stdout)
        self.assertEqual(self.as_root(), "switched to root\nswitched to root\nthe updater ran with --yes\n")
        self.assertEqual(self.channel_file(), "latest\n")
        self.assertEqual(self.server.asked, [])

    def test_where_a_host_is_installed_a_channel_sudo_refuses_to_save_is_not_said_to_be_followed(self):
        self.installed_host("latest\n")
        (self.dir / "refuse").write_text("")
        result = self.run_script(channel="stable")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("follows the stable channel", result.stdout)
        self.assertIn("Stopped: the stable channel could not be saved as root, so this host follows the channel it had and nothing was updated.", result.stderr)
        self.assertEqual((self.as_root(), self.channel_file()), ("", "latest\n"))

    def test_where_a_host_is_installed_and_no_channel_is_given_its_channel_stays(self):
        # The channel file may be root's alone: read as the user, it once fell back to Stable and
        # was written over with it.
        self.installed_host("latest\n")
        self.channel.chmod(0o000)
        self.addCleanup(self.channel.chmod, 0o644)
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.as_root(), "switched to root\nthe updater ran with --yes\n")
        self.channel.chmod(0o644)
        self.assertEqual(self.channel_file(), "latest\n")


if __name__ == "__main__":
    unittest.main()
