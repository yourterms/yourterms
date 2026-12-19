#!/usr/bin/env python3
"""Installs this release of the YourTerms agent host, or puts it in place of the installed one,
starts it as the service yourterms-host, checks that the service it started is the one answering
where the app connects, and prints what the owner needs next
(docs/install.md#installing-the-agent-host). install.sh runs it: sudo ./install.sh
"""

from __future__ import annotations

import base64
import fcntl
import json
import os
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path

SERVICE = "yourterms-host.service"
KEY = Path("/etc/yourterms/vault.key")
OPT = Path("/opt/yourterms")
HOME = Path("/var/lib/yourterms/runner")
UNITS = Path("/etc/systemd/system")
# The one setting this installer writes: the drop-in with the machine's Tailscale address.
ADDRESS = UNITS / f"{SERVICE}.d" / "address.conf"
VARIABLE = "YOURTERMS_HOST_INTERFACE"
# How long the host has, from its restart, to answer where the app connects.
START_SECONDS = 30
STOPS = "see If the installer stops, in app/help/installing.md of the release"


class Stop(Exception):
    """A step that failed, with what to do about it."""


def run(*args: str, **options) -> subprocess.CompletedProcess:
    return subprocess.run(args, check=True, **options)


def output(*args: str) -> str | None:
    """What the command prints, or None when it is missing or fails."""
    try:
        return subprocess.run(args, check=True, capture_output=True, text=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return None


def check_machine() -> None:
    """The machine steps (help/installing.md, What the machine needs first), checked before anything changes."""
    if not shutil.which("systemctl"):
        raise Stop("the host runs as a systemd service, and this machine has no systemd")
    runsc = output("docker", "info", "--format", "{{json .Runtimes.runsc}}")
    if runsc is None:
        raise Stop("Docker does not answer: start it with `sudo systemctl start docker`, then check that `sudo docker info` answers")
    if runsc.strip() == "null":
        raise Stop("Docker has no gVisor runtime runsc: register it as the guide's Docker with gVisor step shows")
    if not os.access("/usr/sbin/nft", os.X_OK):
        raise Stop("nftables is missing, which the host firewall needs: `sudo apt-get install nftables`")
    # The host reads the machine's routes this way to pick its agents' networks (docs/install.md#agents-networks).
    routes = output("ip", "-4", "-j", "route", "show", "table", "all")
    try:
        json.loads(routes or "")
    except ValueError:
        raise Stop("the `ip` command with JSON output is missing, which the host needs to pick its agents' networks: `sudo apt-get install iproute2`") from None


def make_key() -> None:
    """The vault's key, outside the data folder, so a copy or backup of it never holds the key: made
    once and never replaced, because the vault opens only with the key it was made with. The host only
    reads it (YOURTERMS_VAULT_KEY_FILE); its folder holds the host firewall's rules too."""
    KEY.parent.mkdir(parents=True, exist_ok=True)
    os.chown(KEY.parent, 0, 0)
    KEY.parent.chmod(0o755)
    if not KEY.exists():
        if (HOME / "vault.db").exists():
            raise Stop(f"{HOME}/vault.db exists but {KEY} does not: put back the key it was made with (docs/install.md, When the host refuses the vault)")
        descriptor, new = tempfile.mkstemp(dir=KEY.parent, prefix="vault.key.")
        with os.fdopen(descriptor, "w") as file:
            file.write(base64.b64encode(os.urandom(32)).decode() + "\n")
            file.flush()
            os.fsync(file.fileno())
        # Linked into place, which fails rather than replace a key already there, so a power loss
        # leaves the whole key or none and a key the host may have opened its vault with stays.
        try:
            os.link(new, KEY)
        except FileExistsError:
            pass
        os.unlink(new)
        directory = os.open(KEY.parent, os.O_RDONLY)
        os.fsync(directory)
        os.close(directory)
    # Set on every run, so a key put back by hand, such as with a plain copy, is the host's to read.
    shutil.chown(KEY, "root", "yourterms")
    KEY.chmod(0o640)


def place_release(here: Path, opt: Path, version: str) -> Path:
    """Puts the release in `here`, a resolved path, in opt/<version>, readable by all, and points
    opt/current at it. Run from that folder, as from opt/current, the release stays as it is;
    otherwise it is copied beside that folder before the folder is replaced, so a release unpacked
    inside the folder it replaces is copied before it goes."""
    dest = opt / version
    opt.mkdir(parents=True, exist_ok=True)
    if not (dest.exists() and here.samefile(dest)):
        new = opt / f".{version}.new"
        shutil.rmtree(new, ignore_errors=True)
        shutil.copytree(here, new, symlinks=True)
        shutil.rmtree(dest, ignore_errors=True)
        new.rename(dest)
    # The release keeps the modes of the umask it was unpacked under; the service must read all of it.
    for folder, _, files in os.walk(dest):
        os.chmod(folder, 0o755)
        for name in files:
            path = os.path.join(folder, name)
            if not os.path.islink(path):
                os.chmod(path, 0o755 if os.stat(path).st_mode & 0o111 else 0o644)
    link = opt / ".current.new"
    link.unlink(missing_ok=True)
    link.symlink_to(dest)
    link.rename(opt / "current")
    return dest


def sets_address(environment: str, environment_files: str) -> bool:
    """Whether the service's own settings, as systemd reports them (`systemctl show --value` of
    Environment and EnvironmentFiles), set the address already."""
    if any(entry.split("=", 1)[0] == VARIABLE for entry in shlex.split(environment)):
        return True
    for line in environment_files.splitlines():
        path = Path(line.rsplit(" (ignore_errors=", 1)[0])
        if path.is_file() and any(
            entry.split("=", 1)[0].strip() == VARIABLE
            for entry in path.read_text().splitlines()
            if not entry.lstrip().startswith(("#", ";"))
        ):
            return True
    return False


def keep_or_write_address(dropin: Path, environment: str, environment_files: str, tailnet: str | None) -> bool:
    """Writes `dropin` with the machine's Tailscale address, since the host asks for no sign-in and is
    reached over Tailscale only, when the machine has one and nothing sets the address yet. An address
    set before, by this installer or by hand, stays as it is. Returns whether it wrote."""
    if not tailnet or dropin.exists() or sets_address(environment, environment_files):
        return False
    dropin.parent.mkdir(parents=True, exist_ok=True)
    dropin.write_text(
        "# Written by install.sh: this machine's Tailscale address, where the app connects.\n"
        f"[Unit]\nAfter=tailscaled.service\n\n[Service]\nEnvironment={VARIABLE}={tailnet}\n"
    )
    return True


def status(family: int, address: str | tuple[str, int], timeout: float) -> dict | None:
    """The runner's answer to runner/status at `address`, or None."""
    try:
        with socket.socket(family) as connection:
            connection.settimeout(max(timeout, 0.01))
            connection.connect(address)
            connection.sendall(b'{"jsonrpc":"2.0","id":1,"method":"runner/status"}\n')
            return json.loads(connection.makefile("rb").readline())["result"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def wait_for_host(own_socket: Path, address: Callable[[], tuple[str, int] | None], version: str, seconds: float) -> tuple[str, int] | None:
    """The address where the app reaches the service just started, once the runner on the service's
    own socket, in its home, which no other runner uses, answers with this release's version and the
    same process ID as the runner at that address; None when that takes longer than `seconds`. So
    another runner that took the port, such as a development host's, never passes for it."""
    deadline = time.monotonic() + seconds
    while (left := deadline - time.monotonic()) > 0:
        where = address()
        mine = status(socket.AF_UNIX, str(own_socket), left)
        if where and mine and mine.get("runnerVersion") == version:
            theirs = status(socket.AF_INET, where, deadline - time.monotonic())
            if theirs and theirs.get("processId") == mine.get("processId"):
                return where
        time.sleep(max(0, min(1, deadline - time.monotonic())))
    return None


def service_address() -> tuple[str, int] | None:
    """Where the running service listens for the app: the address in its process's own environment,
    else loopback, at the port the host saved."""
    try:
        pid = output("systemctl", "show", "-p", "MainPID", "--value", SERVICE) or "0"
        environ = Path(f"/proc/{pid.strip()}/environ").read_bytes().split(b"\0")
        port = int((HOME / "port").read_text())
    except (OSError, ValueError):
        return None
    values = [entry.split(b"=", 1)[1].decode() for entry in environ if entry.startswith(f"{VARIABLE}=".encode())]
    # An empty value sets none, as for the host itself.
    return ((values or [""])[-1] or "127.0.0.1", port)


def install() -> None:
    if os.geteuid() != 0:
        raise Stop("run it as root, with sudo")
    # One install at a time, and every decision below from what the machine holds once it is this
    # install's turn: two at once could each make a vault key, or one delete a release the other runs.
    lock = open("/run/lock/yourterms-install", "w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    # What it makes is readable by the service and writable by root only, whatever umask sudo passes on.
    os.umask(0o022)
    # Resolved now, under the lock: run as opt/current/install.sh, the release `current` points at.
    here = Path(__file__).resolve().parent
    version = (here / "VERSION").read_text().strip()
    check_machine()
    # Applied only when its table is not loaded: reapplying restarts its unit, which drops the table
    # before it loads it again, and a development host on the machine may have agents behind it.
    if output("nft", "list", "table", "inet", "yourterms_agents") is None:
        run("python3", str(here / "host-firewall.py"), "apply")
    # The host's own user, without a login, whose home holds the host's data.
    if output("id", "yourterms") is None:
        run("useradd", "--system", "--user-group", "--home-dir", str(HOME.parent), "--no-create-home", "--shell", "/usr/sbin/nologin", "yourterms")
    make_key()
    run("docker", "build", "-t", "yourterms-agent:yourterms", "--label", "yourterms.stack=yourterms", str(here / "app/apps/runner/agent-image"))
    # Each version in a folder of its own, root's, and `current` points at the one the service runs.
    dest = place_release(here, OPT, version)
    os.chown(OPT, 0, 0)
    OPT.chmod(0o755)
    shutil.copy(dest / SERVICE, UNITS / SERVICE)
    (UNITS / SERVICE).chmod(0o644)
    run("systemctl", "daemon-reload")
    tailnet = (output("tailscale", "ip", "-4") or "").split("\n")[0] or None
    if keep_or_write_address(
        ADDRESS,
        output("systemctl", "show", "-p", "Environment", "--value", SERVICE) or "",
        output("systemctl", "show", "-p", "EnvironmentFiles", "--value", SERVICE) or "",
        tailnet,
    ):
        run("systemctl", "daemon-reload")
    run("systemctl", "enable", SERVICE)
    run("systemctl", "restart", SERVICE)
    where = wait_for_host(HOME / "runner.sock", service_address, version, START_SECONDS)
    if where is None:
        raise Stop(f"the host did not answer within {START_SECONDS} seconds; `sudo journalctl -u yourterms-host` says why")
    if output("nft", "list", "table", "inet", "yourterms_agents") is None:
        raise Stop("the host firewall's table is not loaded: `sudo systemctl restart yourterms-agent-firewall` loads it")

    address = f"{where[0]}:{where[1]}"
    print(f"\nThe YourTerms agent host {version} runs as {SERVICE}, behind the firewall that keeps the agents' computers off this machine and its network.\n")
    if where[0] == "127.0.0.1":
        print(f"It answers on this machine only ({address}), so the app cannot reach it from another device yet. Put this machine on Tailscale (https://tailscale.com/download), sign in, and run this installer again.")
    else:
        print(f"In the app, enter this agent host's address: {address}")
    print(f"\nKeep a copy of the vault's key, {KEY}, apart from the data in {HOME.parent} and its backups, such as in your password manager (sudo cat {KEY} shows it). Without it, the saved model keys and connections cannot be read back from a backup.")


def main() -> int:
    try:
        install()
    except Stop as stop:
        print(f"install: {stop} ({STOPS})", file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(f"install: `{' '.join(error.cmd)}` failed; its output above says why ({STOPS})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
