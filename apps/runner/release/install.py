#!/usr/bin/env python3
"""Installs this release of the YourTerms agent host, or puts it in place of the installed one,
starts it as the service yourterms-host, checks that the service it started is the one answering
where the app connects, and prints what the owner needs next
(docs/install.md#installing-the-agent-host). install.sh runs it: sudo ./install.sh

Every system path is under the root that main() passes, `/`; every change to the system is a
command (systemctl, docker, chown, useradd and the like), found on PATH.
"""

from __future__ import annotations

import base64
import fcntl
import glob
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
# The host's update (app/apps/runner/src/update.ts), which the release ships beside the host: its
# service, which the timer starts, and the nightly timer, which the first install turns on.
TIMER = "yourterms-host-update.timer"
UPDATE_UNITS = ("yourterms-host-update.service", TIMER)
VARIABLE = "YOURTERMS_HOST_INTERFACE"
# How long the host has, from its restart, to pass the start-up check; every query counts.
START_SECONDS = 30
STOPS = "see If the installer stops, in app/help/installing.md of the release"

Clock = Callable[[], float]
Sleep = Callable[[float], None]


class Stop(Exception):
    """A step that failed, with what to do about it."""


class Machine:
    """The system paths the installer reads and writes, under `root`."""

    def __init__(self, root: Path):
        self.lock = root / "run/lock/yourterms-install"
        self.key = root / "etc/yourterms/vault.key"
        self.opt = root / "opt/yourterms"
        self.home = root / "var/lib/yourterms/runner"
        self.units = root / "etc/systemd/system"
        self.unit = self.units / SERVICE
        # The owner's update command, a link into the release `current` points at.
        self.update = root / "usr/local/sbin/yourterms-host-update"
        # The one setting this installer writes: the drop-in with the machine's Tailscale address.
        self.address = root / "etc/systemd/system" / f"{SERVICE}.d" / "address.conf"


def run(*args: str) -> None:
    subprocess.run(args, check=True)


def output(*args: str, timeout: float | None = None) -> str | None:
    """What the command prints, or None when it is missing, fails or takes longer than `timeout`."""
    try:
        return subprocess.run(args, check=True, capture_output=True, text=True, timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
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
    if not shutil.which("nft"):
        raise Stop("nftables is missing, which the host firewall needs: `sudo apt-get install nftables`")
    # The host reads the machine's routes this way to pick its agents' networks.
    try:
        json.loads(output("ip", "-4", "-j", "route", "show", "table", "all") or "")
    except ValueError:
        raise Stop("the `ip` command with JSON output is missing, which the host needs to pick its agents' networks: `sudo apt-get install iproute2`") from None


def address_settings() -> tuple[str, str]:
    """What systemd reports of the service's Environment and EnvironmentFiles (`systemctl show
    --value`), read before the installer replaces or reloads anything, so it sees what the owner set."""
    environment = output("systemctl", "show", "-p", "Environment", "--value", SERVICE)
    files = output("systemctl", "show", "-p", "EnvironmentFiles", "--value", SERVICE)
    if environment is None or files is None:
        raise Stop("systemd did not say how yourterms-host.service is set up: `systemctl show yourterms-host` says why")
    return environment, files


def sets_address(environment: str, environment_files: str) -> bool:
    """Whether those settings set the address: an Environment entry, or a line of an environment
    file they name, wildcards included, that is not a comment."""
    if any(entry.split("=", 1)[0] == VARIABLE for entry in shlex.split(environment)):
        return True
    for line in environment_files.splitlines():
        for name in glob.glob(line.rsplit(" (ignore_errors=", 1)[0]):
            lines = Path(name).read_text().splitlines() if os.path.isfile(name) else []
            if any(entry.split("=", 1)[0].strip() == VARIABLE for entry in lines if not entry.lstrip().startswith(("#", ";"))):
                return True
    return False


def keep_or_write_address(dropin: Path, environment: str, environment_files: str, tailnet: str | None) -> bool:
    """Writes `dropin` with the machine's Tailscale address, since the host asks for no sign-in and is
    reached over Tailscale only, when the machine has one and nothing set the address. A file already
    there, made before or meanwhile, stays as it is. Returns whether it wrote."""
    if not tailnet or sets_address(environment, environment_files):
        return False
    dropin.parent.mkdir(parents=True, exist_ok=True)
    try:
        with open(dropin, "x") as file:
            file.write(
                "# Written by install.sh: this machine's Tailscale address, where the app connects.\n"
                f"[Unit]\nAfter=tailscaled.service\n\n[Service]\nEnvironment={VARIABLE}={tailnet}\n"
            )
    except FileExistsError:
        return False
    return True


def unit_is_ours(unit: Path, opt: Path) -> bool:
    """Whether the installer may replace the unit file: it is missing, or a release in `opt`
    shipped it as it is. One edited by hand, as with `systemctl edit --full`, is the owner's."""
    if not unit.exists():
        return True
    text = unit.read_bytes()
    return any(text == shipped.read_bytes() for shipped in opt.glob(f"*/{unit.name}"))


def make_key(key: Path, home: Path) -> None:
    """The vault's key, outside the data folder, so a copy or backup of it never holds the key: made
    once and never replaced, because the vault opens only with the key it was made with. The host only
    reads it (YOURTERMS_VAULT_KEY_FILE); its folder holds the host firewall's rules too."""
    key.parent.mkdir(parents=True, exist_ok=True)
    run("chown", "root:root", str(key.parent))
    key.parent.chmod(0o755)
    if not key.exists():
        if (home / "vault.db").exists():
            raise Stop(f"{home}/vault.db exists but {key} does not: put back the key it was made with")
        descriptor, new = tempfile.mkstemp(dir=key.parent, prefix="vault.key.")
        with os.fdopen(descriptor, "w") as file:
            file.write(base64.b64encode(os.urandom(32)).decode() + "\n")
            file.flush()
            os.fsync(file.fileno())
        # Linked into place, which fails rather than replace a key already there, so a power loss
        # leaves the whole key or none and a key the host may have opened its vault with stays.
        try:
            os.link(new, key)
        except FileExistsError:
            pass
        os.unlink(new)
        directory = os.open(key.parent, os.O_RDONLY)
        os.fsync(directory)
        os.close(directory)
    # Set on every run, so a key put back by hand, such as with a plain copy, is the host's to read.
    run("chown", "root:yourterms", str(key))
    key.chmod(0o640)


def place_release(here: Path, opt: Path, version: str) -> Path:
    """Puts the release in `here`, a resolved path, in opt/<version>, readable by all, and points
    opt/current at it. Run from that folder, as from opt/current, the release stays as it is.
    Otherwise it goes to a new folder of its own first, and replaces opt/<version> only once that
    copy is complete, so no folder it may be running from, such as one an interrupted install
    left, goes before it is copied."""
    dest = opt / version
    opt.mkdir(parents=True, exist_ok=True)
    if not (dest.exists() and here.samefile(dest)):
        new = Path(tempfile.mkdtemp(dir=opt, prefix=f".{version}."))
        shutil.copytree(here, new, symlinks=True, dirs_exist_ok=True)
        if dest.exists():
            old = Path(tempfile.mkdtemp(dir=opt, prefix=f".{version}.old."))
            dest.rename(old / "release")
            new.rename(dest)
            shutil.rmtree(old)
        else:
            new.rename(dest)
    # The release keeps the modes of the umask it was unpacked under; the service must read all of it.
    for folder, _, files in os.walk(dest):
        os.chmod(folder, 0o755)
        for name in files:
            path = os.path.join(folder, name)
            if not os.path.islink(path):
                os.chmod(path, 0o755 if os.stat(path).st_mode & 0o111 else 0o644)
    point(opt / "current", dest)
    return dest


def put_unit(shipped: Path, unit: Path) -> None:
    """Writes the unit beside its place and renames it there, so a write that fails, such as on a
    full disk, leaves the unit as it was rather than cut off, which every later install would take
    for the owner's edit and leave in place."""
    new = unit.with_name(f".{unit.name}.new")
    shutil.copyfile(shipped, new)
    new.chmod(0o644)
    new.rename(unit)


def point(link: Path, target: Path) -> None:
    """Makes `link` a symbolic link to `target` in one rename, so it never is missing meanwhile."""
    new = link.with_name(f".{link.name}.new")
    new.unlink(missing_ok=True)
    new.symlink_to(target)
    new.rename(link)


def status(family: int, address: str | tuple[str, int], deadline: float, clock: Clock) -> dict | None:
    """The runner's answer to runner/status at `address`, or None, given only until `deadline`."""
    try:
        with socket.socket(family) as connection:
            reply = b""
            while b"\n" not in reply:
                left = deadline - clock()
                if left <= 0:
                    return None
                connection.settimeout(left)
                if not reply:
                    connection.connect(address)
                    connection.sendall(b'{"jsonrpc":"2.0","id":1,"method":"runner/status"}\n')
                chunk = connection.recv(65536)
                if not chunk:
                    return None
                reply += chunk
            return json.loads(reply.split(b"\n", 1)[0])["result"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def wait_for_host(
    own_socket: Path,
    address: Callable[[float], tuple[str, int] | None],
    version: str,
    seconds: float,
    clock: Clock,
    sleep: Sleep,
) -> tuple[str, int] | None:
    """The address where the app reaches the service just started, once the runner on the service's
    own socket, in its home, which no other runner uses, answers with this release's version and the
    same process ID as the runner at that address; None when that takes longer than `seconds`, which
    every query and probe counts against. So another runner that took the port, such as a
    development host's, never passes for it."""
    deadline = clock() + seconds
    while clock() < deadline:
        where = address(deadline - clock())
        mine = status(socket.AF_UNIX, str(own_socket), deadline, clock) if where else None
        if where and mine and mine.get("runnerVersion") == version:
            theirs = status(socket.AF_INET, where, deadline, clock)
            if theirs and theirs.get("processId") == mine.get("processId") and clock() < deadline:
                return where
        sleep(max(0, min(1, deadline - clock())))
    return None


def service_address(home: Path, timeout: float) -> tuple[str, int] | None:
    """Where the running service listens for the app: the address in its process's own environment,
    else loopback, at the port the host saved."""
    pid = output("systemctl", "show", "-p", "MainPID", "--value", SERVICE, timeout=max(timeout, 0.01))
    try:
        environ = Path(f"/proc/{(pid or '0').strip()}/environ").read_bytes().split(b"\0")
        port = int((home / "port").read_text())
    except (OSError, ValueError):
        return None
    values = [entry.split(b"=", 1)[1].decode() for entry in environ if entry.startswith(f"{VARIABLE}=".encode())]
    # An empty value sets none, as for the host itself.
    return ((values or [""])[-1] or "127.0.0.1", port)


def install(script: Path, root: Path, clock: Clock, sleep: Sleep) -> None:
    machine = Machine(root)
    # One install at a time, and every decision below from what the machine holds once it is this
    # install's turn: two at once could each make a vault key, or one delete a release the other runs.
    with open(machine.lock, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # What it makes is readable by the service and writable by root only, whatever umask sudo passes on.
        os.umask(0o022)
        # Resolved now, under the lock: run as opt/current/install.sh, the release `current` points at.
        here = script.resolve().parent
        version = (here / "VERSION").read_text().strip()
        check_machine()
        # Before the installer replaces or reloads anything, so these are what the owner set.
        environment, environment_files = address_settings()
        ours = [name for name in (SERVICE, *UPDATE_UNITS) if unit_is_ours(machine.units / name, machine.opt)]
        # The first install on this machine, by the timer's unit not being there yet: it turns
        # nightly updates on, and any later run leaves them as the owner set them.
        first = not (machine.units / TIMER).exists()
        # Applied only when its table is not loaded: reapplying restarts its unit, which drops the
        # table before it loads it again, and a development host may have agents behind it.
        if output("nft", "list", "table", "inet", "yourterms_agents") is None:
            run("python3", str(here / "host-firewall.py"), "apply")
        # The host's own user, without a login, whose home holds the host's data.
        if output("id", "yourterms") is None:
            run("useradd", "--system", "--user-group", "--home-dir", "/var/lib/yourterms", "--no-create-home", "--shell", "/usr/sbin/nologin", "yourterms")
        make_key(machine.key, machine.home)
        run("docker", "build", "-t", "yourterms-agent:yourterms", "--label", "yourterms.stack=yourterms", str(here / "app/apps/runner/agent-image"))
        # Each version in a folder of its own, root's, and `current` points at the one the service runs.
        dest = place_release(here, machine.opt, version)
        run("chown", "root:root", str(machine.opt))
        machine.opt.chmod(0o755)
        for name in ours:
            put_unit(dest / name, machine.units / name)
        machine.update.parent.mkdir(parents=True, exist_ok=True)
        point(machine.update, machine.opt / "current/app/apps/runner/src/update.ts")
        tailnet = (output("tailscale", "ip", "-4") or "").split("\n")[0] or None
        keep_or_write_address(machine.address, environment, environment_files, tailnet)
        run("systemctl", "daemon-reload")
        run("systemctl", "enable", SERVICE)
        if first:
            run("systemctl", "enable", "--now", TIMER)
        run("systemctl", "restart", SERVICE)
        where = wait_for_host(
            machine.home / "runner.sock",
            lambda timeout: service_address(machine.home, timeout),
            version,
            START_SECONDS,
            clock,
            sleep,
        )
        if where is None:
            raise Stop(f"the host did not answer within {START_SECONDS} seconds; `sudo journalctl -u yourterms-host` says why")
        if output("nft", "list", "table", "inet", "yourterms_agents") is None:
            raise Stop("the host firewall's table is not loaded: `sudo systemctl restart yourterms-agent-firewall` loads it")

    address = f"{where[0]}:{where[1]}"
    key = "/etc/yourterms/vault.key"
    print(f"\nThe YourTerms agent host {version} runs as {SERVICE}, behind the firewall that keeps the agents' computers off this machine and its network.\n")
    if where[0] == "127.0.0.1":
        print(f"It answers on this machine only ({address}), so the app cannot reach it from another device yet. Put this machine on Tailscale (https://tailscale.com/download), sign in, and run the installer again: sudo /opt/yourterms/current/install.sh")
    else:
        print(f"In the app, enter this agent host's address: {address}")
    print(f"\nKeep a copy of the vault's key, {key}, apart from the data in /var/lib/yourterms and its backups, such as in your password manager (sudo cat {key} shows it). Without it, the saved model keys and connections cannot be read back from a backup.")


def main() -> int:
    if os.geteuid() != 0:
        print(f"install: run it as root, with sudo ({STOPS})", file=sys.stderr)
        return 1
    try:
        install(Path(__file__), Path("/"), time.monotonic, time.sleep)
    except Stop as stop:
        print(f"install: {stop} ({STOPS})", file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(f"install: `{' '.join(error.cmd)}` failed; its output above says why ({STOPS})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
