#!/usr/bin/env python3
"""The machine test: the agent host's install and update on a real machine with systemd, Docker
and gVisor, run as an owner runs them, with sudo (docs/testing.md#the-machine-test).

  python3 apps/runner/release/machine_test.py

The full tier runs it on a fresh runner (.github/workflows/full.yml). Run it yourself only on a
throwaway machine, because it installs the host and leaves it there: as a user with sudo, on Linux
x64 with systemd, prepared as help/installing.md's Docker with gVisor step says, with the tools
this repository's build needs (git, just, pnpm and the pinned Node.js, docs/install.md#tools). It
stops before changing anything where a host is installed already.

It builds the host's release from this checkout's commit twice, at FIRST and SECOND, as
release.yml does, then takes the steps in main(), running the member pages' commands from the
pages themselves. Updates go through the installed updater (machine-update.ts) with a key made
here. It stops at the first check that fails, naming the step and what it expected. Its log, each
update's output and, on a failure, the services' journal are in apps/runner/out/machine-test/.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
LOGS = ROOT / "apps/runner/out/machine-test"
# Release versions no published release has, in the order an owner would get them.
FIRST, SECOND, BROKEN = "2000.1.1", "2000.1.2", "2000.1.3"
KEY = "/etc/yourterms/vault.key"
# An owner's setting for a model, as `sudo systemctl edit yourterms-host` saves one: a key for the
# development proxy's route and an address where nothing answers, so the host offers models and
# makes its first agent and that agent's computer, and no model call leaves the machine.
MODEL = "[Service]\nEnvironment=CLIPROXY_API_KEY=machine-test YOURTERMS_MODEL_BASE_URL=http://127.0.0.1:9/v1\n"

step = "start"
STARTED = time.monotonic()


class Failed(Exception):
    """A check that did not hold, saying what was expected."""


def expect(holds: bool, expected: str) -> None:
    if not holds:
        raise Failed(f"expected {expected}")


def sh(*args: str | Path, cwd: Path | None = None, input: str | None = None, check: bool = True) -> subprocess.CompletedProcess:
    """Runs a command, its output into the log and onto the terminal."""
    command = " ".join(str(arg) for arg in args)
    result = subprocess.run([str(arg) for arg in args], cwd=cwd, input=input, capture_output=True, text=True)
    with open(LOGS / "machine-test.log", "a") as log:
        log.write(f"$ {command}\n{result.stdout}{result.stderr}")
    print(f"$ {command}\n{result.stdout}{result.stderr}", end="", flush=True)
    if check and result.returncode != 0:
        raise Failed(f"`{command}` to succeed; it exited with {result.returncode}")
    return result


def sudo(*args: str | Path, **options) -> subprocess.CompletedProcess:
    return sh("sudo", *args, **options)


def quiet(*args: str | Path) -> subprocess.CompletedProcess:
    """Runs a command as root for a check, keeping its output, which may name a key's digest,
    off the terminal and the log."""
    return subprocess.run(["sudo", *(str(arg) for arg in args)], capture_output=True, text=True)


def output(*args: str | Path) -> str:
    return quiet(*args).stdout.strip()


def succeeds(*args: str | Path) -> bool:
    return quiet(*args).returncode == 0


def blocks(page: str, heading: str) -> list[str]:
    """The ```sh blocks of the section `heading` of `page`, as an owner copies them."""
    lines = (ROOT / page).read_text().splitlines()
    level = heading.split(" ")[0]
    found: list[str] = []
    block: list[str] | None = None
    indent = 0
    for line in lines[lines.index(heading) + 1 :]:
        if block is None and line.startswith("#") and len(line.split(" ")[0]) <= len(level):
            break
        if block is None and line.strip() == "```sh":
            block, indent = [], len(line) - len(line.lstrip())
        elif block is not None and line.strip() == "```":
            found.append("\n".join(block) + "\n")
            block = None
        elif block is not None:
            block.append(line[indent:])
    return found


def page(page: str, heading: str, index: int, cwd: Path, **values: str) -> str:
    """Runs the page's block as written, each `<name>` it shows put in as the page says; its output."""
    text = blocks(page, heading)[index]
    for name, value in values.items():
        expect(name in text, f"{page}, {heading}, to show {name}")
        text = text.replace(name, value)
    return sh("bash", "-ec", text, cwd=cwd).stdout


class Client:
    """The host's protocol over TCP, where the app connects."""

    def __init__(self, address: str):
        host, port = address.rsplit(":", 1)
        self.socket = socket.create_connection((host, int(port)), timeout=60)
        self.file = self.socket.makefile("rwb")
        self.last = 0
        self.notes: list[dict] = []

    def close(self) -> None:
        self.file.close()
        self.socket.close()

    def read(self, waiting_for: str) -> dict:
        try:
            line = self.file.readline()
        except TimeoutError:
            raise Failed(f"{waiting_for} within 60 seconds") from None
        expect(bool(line), f"{waiting_for} before the host closed the connection")
        return json.loads(line)

    def call(self, method: str, params: dict | None = None) -> dict:
        self.last += 1
        request = {"jsonrpc": "2.0", "id": self.last, "method": method} | ({"params": params} if params else {})
        self.file.write(json.dumps(request).encode() + b"\n")
        self.file.flush()
        while (reply := self.read(f"an answer to {method}")).get("id") != self.last:
            self.notes.append(reply)
        expect("error" not in reply, f"{method} to succeed, not {reply.get('error')}")
        return reply["result"]

    def wait(self, event: str) -> None:
        """Until the chat sends `event`, also when it came before the answer it waited for."""

        def sent(note: dict) -> bool:
            return note.get("method") == "thread/event" and note["params"]["event"]["type"] == event

        while not any(sent(note) for note in self.notes):
            self.notes.append(self.read(event))


def status(address: str) -> dict:
    with contextlib.closing(Client(address)) as client:
        return client.call("runner/status")


def wait_for_host(address: str) -> dict:
    """runner/status once the service just restarted answers, within a minute."""
    deadline = time.monotonic() + 60
    while True:
        try:
            return status(address)
        except OSError:
            expect(time.monotonic() < deadline, f"the host to answer at {address} within 60 seconds of its restart")
            time.sleep(1)


def chat(address: str) -> tuple[list[dict], str]:
    """The host's agents, and its first agent's chat as the app opens it."""
    with contextlib.closing(Client(address)) as client:
        agents = client.call("agent/list")["agents"]
        expect(len(agents) == 1, f"one agent, not {len(agents)}")
        snapshot = client.call("thread/subscribe", {"threadId": agents[0]["chatId"], "afterSeq": None})
        return agents, json.dumps(snapshot)


def send(address: str, text: str) -> None:
    """A member's message to the agent's chat, then Stop, since with no model its turn would retry
    for minutes; returns once the turn ended."""
    with contextlib.closing(Client(address)) as client:
        agent = client.call("agent/list")["agents"][0]
        client.call("thread/subscribe", {"threadId": agent["chatId"], "afterSeq": None})
        turn = client.call("turn/start", {"submissionId": str(uuid.uuid4()), "threadId": agent["chatId"], "text": text})
        client.call("turn/interrupt", turn)
        client.wait("turn/completed")


def computer() -> str:
    """The agent's computer, which must run under gVisor; its container's ID."""
    ids = output("docker", "ps", "-aq", "--filter", "label=yourterms.stack=yourterms").split()
    expect(len(ids) == 1, f"one agent's computer, not {len(ids)}")
    state = output("docker", "inspect", "-f", "{{.HostConfig.Runtime}} {{.State.Running}}", ids[0])
    expect(state == "runsc true", f"the agent's computer running under gVisor (runsc true), not {state!r}")
    return ids[0]


class Host:
    """What the steps check of the installed host, against what it held before."""

    def __init__(self, address: str):
        self.address = address
        self.key = output("sha256sum", KEY)
        self.agent = ""
        self.computer = ""

    def check(self, version: str, kept: tuple[str, ...] = (), gone: tuple[str, ...] = ()) -> None:
        """The host as an owner sees it after an install or update to `version`, holding the
        messages `kept` and none of `gone`, with the key, its agent and computer as before."""
        expect(output("systemctl", "is-active", "yourterms-host") == "active", "yourterms-host.service to be active")
        reported = status(self.address)
        expect(reported["runnerVersion"] == version, f"runner/status to report {version}, not {reported['runnerVersion']}")
        expect(output("readlink", "/opt/yourterms/current") == f"/opt/yourterms/{version}", f"/opt/yourterms/current to point at {version}")
        expect(succeeds("nft", "list", "table", "inet", "yourterms_agents"), "the host firewall's table inet yourterms_agents to be loaded")
        expect(output("systemctl", "is-active", "yourterms-agent-firewall") == "active", "yourterms-agent-firewall.service to be active")
        expect(output("stat", "-c", "%a %U:%G", KEY) == "640 root:yourterms", f"{KEY} to be 640 root:yourterms, as docs/install.md#the-vaults-key says")
        expect(output("sha256sum", KEY) == self.key, f"{KEY} to be the key the first install made")
        expect(not succeeds("test", "-e", "/var/lib/yourterms/runner/vault.key"), "no vault.key in the host's data")
        # The key list the release ships, which the test's own key never replaces.
        shipped = output("cat", f"/opt/yourterms/{version}/app/packages/protocol/src/release-key.json")
        commits = subprocess.run(["git", "-C", ROOT, "show", "HEAD:packages/protocol/src/release-key.json"], capture_output=True, text=True).stdout
        expect(shipped == commits.strip(), f"{version} to ship this commit's release-key.json")
        if not self.agent:
            return
        agents, text = chat(self.address)
        expect(agents[0]["id"] == self.agent, "the agent made before")
        expect(computer() == self.computer, "the agent's computer made before")
        for message in kept:
            expect(message in text, f"the chat to hold {message!r}")
        for message in gone:
            expect(message not in text, f"the chat not to hold {message!r}")


def begin(name: str) -> None:
    global step
    step = name
    print(f"\n== {name} ({round(time.monotonic() - STARTED)} s)", flush=True)


def build(work: Path, downloads: Path) -> None:
    """Both releases, built from this commit as release.yml builds one, in a worktree of their own
    so the version stamp leaves this checkout as it is."""
    tree = work / "tree"
    sh("git", "-C", ROOT, "worktree", "add", "--detach", tree, "HEAD")
    try:
        for version in (FIRST, SECOND):
            sh("python3", "scripts/version.py", "stamp", version, cwd=tree)
            sh("just", "host-release", cwd=tree)
            shutil.move(tree / "apps/runner/out" / archive(version), downloads)
    finally:
        sh("git", "-C", ROOT, "worktree", "remove", "--force", tree)


def archive(version: str) -> str:
    return f"yourterms-host-{version}-linux-x64.tar.gz"


def as_root(info: tarfile.TarInfo) -> tarfile.TarInfo:
    info.uid = info.gid = 0
    info.uname = info.gname = "root"
    return info


def broken(work: Path, downloads: Path) -> Path:
    """SECOND's archive as BROKEN, whose host stops as it starts, as one whose storage step failed."""
    with tarfile.open(downloads / archive(SECOND)) as source:
        source.extractall(work / "broken", filter="data")
    folder = work / "broken" / f"yourterms-host-{BROKEN}-linux-x64"
    (work / "broken" / f"yourterms-host-{SECOND}-linux-x64").rename(folder)
    (folder / "VERSION").write_text(f"{BROKEN}\n")
    (folder / "app/apps/runner/src/main.ts").write_text('throw new Error("machine test: this release cannot start");\n')
    with tarfile.open(work / archive(BROKEN), "w:gz") as target:
        target.add(folder, arcname=folder.name, filter=as_root)
    return work / archive(BROKEN)


def update(work: Path, version: str, release: Path) -> subprocess.CompletedProcess:
    """The installed updater taking `release`, published as `version` with a list signed by the
    test's key; its output is kept as update-<version>.txt."""
    folder = work / f"release-{version}"
    folder.mkdir()
    shutil.copy(release, folder / archive(version))
    digest = hashlib.sha256((folder / archive(version)).read_bytes()).hexdigest()
    (folder / "SHA256SUMS").write_text(f"{digest}  {archive(version)}\n")
    sh("ssh-keygen", "-q", "-Y", "sign", "-f", work / "key", "-n", "yourterms-latest", folder / "SHA256SUMS")
    result = sudo("/opt/yourterms/current/node/bin/node", HERE / "machine-update.ts", version, folder, work / "key.pub", check=False)
    (LOGS / f"update-{version}.txt").write_text(result.stdout + result.stderr)
    return result


def run(work: Path) -> None:
    downloads = work / "downloads"
    downloads.mkdir()

    begin("the machine, prepared as help/installing.md says")
    expect(not Path("/opt/yourterms").exists() and not Path("/var/lib/yourterms").exists(), "no host installed on this machine, since the test installs its own")
    runsc = output("docker", "info", "--format", "{{json .Runtimes.runsc}}")
    expect("--allow-suid" in runsc, f"Docker's runtime runsc with --allow-suid, not {runsc!r}")

    begin(f"build {FIRST} and {SECOND} as release.yml does")
    build(work, downloads)
    sh("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", work / "key")

    begin(f"install {FIRST} as help/installing.md says")
    printed = page("help/installing.md", "### Install it", 0, downloads, **{"<version>": FIRST})
    expect(f"The YourTerms agent host {FIRST} runs as yourterms-host.service" in printed, "the installer to say the host runs")
    found = re.search(r"\((127\.0\.0\.1:\d+)\)|agent host's address: (\S+)", printed)
    expect(found is not None, "the installer to print the host's address")
    host = Host(next(group for group in found.groups() if group))
    host.check(FIRST)
    expect(output("systemctl", "is-enabled", "yourterms-host") == "enabled", "yourterms-host.service to start with the machine")
    expect(output("systemctl", "is-enabled", "yourterms-host-update.timer") == "disabled", "the nightly update to be off")
    usage = sudo("yourterms-host-update", "--help", check=False)
    expect(usage.returncode == 2 and "usage: yourterms-host-update" in usage.stderr, "the update command to load and print its usage")

    begin("an agent's computer under gVisor, and a member's message")
    sudo("mkdir", "-p", "/etc/systemd/system/yourterms-host.service.d")
    sudo("tee", "/etc/systemd/system/yourterms-host.service.d/model.conf", input=MODEL)
    sudo("systemctl", "daemon-reload")
    sudo("systemctl", "restart", "yourterms-host")
    expect(wait_for_host(host.address)["modelReady"], "runner/status to report a model ready")
    agents, _ = chat(host.address)
    host.agent, host.computer = agents[0]["id"], computer()
    send(host.address, "machine test message one")
    host.check(FIRST, kept=("machine test message one",))

    begin(f"install {FIRST} again over itself")
    again = sudo("/opt/yourterms/current/install.sh").stdout
    expect(f"({host.address})" in again or f"address: {host.address}" in again, f"the installer to print the same address, {host.address}")
    host.check(FIRST, kept=("machine test message one",))
    expect(status(host.address)["modelReady"], "the owner's setting kept")

    begin(f"update {FIRST} to {SECOND} with the update command's own update")
    sh("bash", "-ec", "echo latest | sudo tee /etc/yourterms/channel")
    result = update(work, SECOND, downloads / archive(SECOND))
    expect(result.returncode == 0 and f"update: the host runs {SECOND}" in result.stdout, f"the update to end with `update: the host runs {SECOND}` and status 0, not {result.returncode}")
    host.check(SECOND, kept=("machine test message one",))
    expect(output("ls", "/opt/yourterms").split() == sorted(["current", FIRST, SECOND]), f"/opt/yourterms to keep {FIRST} and {SECOND}")
    expect(succeeds("test", "-f", f"/var/lib/yourterms-backups/{FIRST}/runner/runner.db"), f"the backup of {FIRST}'s data")

    begin(f"go back to {FIRST} as help/updating.md says after the update command")
    send(host.address, "machine test message two")
    host.check(SECOND, kept=("machine test message one", "machine test message two"))
    heading = "### Going back after the update command"
    page("help/updating.md", heading, 0, downloads)
    text = blocks("help/updating.md", heading)[1]
    expect(re.search(r"^v=\S+$", text, re.M) is not None, "help/updating.md's block to set v=")
    result = sh("bash", "-ec", re.sub(r"^v=\S+$", f"v={FIRST}", text, flags=re.M), cwd=downloads)
    expect("runs as yourterms-host.service" in result.stdout, "the older release's installer to end with `runs as yourterms-host.service`")
    host.check(FIRST, kept=("machine test message one",), gone=("machine test message two",))
    sudo("rm", "-rf", "/var/lib/yourterms.after-update")

    begin(f"install {SECOND} over {FIRST} by hand, as help/updating.md says")
    copy = page("help/updating.md", "### By hand", 0, downloads).strip().splitlines()[-1]
    expect(succeeds("test", "-f", f"{copy}/runner/runner.db"), "the by-hand copy of the data")
    page("help/installing.md", "### Install it", 0, downloads, **{"<version>": SECOND})
    host.check(SECOND, kept=("machine test message one",))
    send(host.address, "machine test message three")
    host.check(SECOND, kept=("machine test message one", "machine test message three"))

    begin(f"update {SECOND} to {BROKEN}, which cannot start, and go back")
    result = update(work, BROKEN, broken(work, downloads))
    expect(result.returncode == 1 and f"update: the host runs {SECOND} again, on the data as it was" in result.stdout, f"the update to end with `update: the host runs {SECOND} again, on the data as it was` and status 1, not {result.returncode}")
    host.check(SECOND, kept=("machine test message one", "machine test message three"))
    expect(output("ls", "/opt/yourterms").split() == sorted(["current", SECOND]), f"/opt/yourterms to keep {SECOND} alone")
    expect(not succeeds("test", "-e", "/var/lib/yourterms.failed"), "/var/lib/yourterms.failed deleted once the host ran again")

    begin(f"go back to {FIRST} by hand, as help/updating.md says for an older release")
    heading = "### Going back to an older release"
    page("help/updating.md", heading, 0, downloads, **{"<older version>": FIRST})
    host.check(FIRST, kept=("machine test message one", "machine test message three"))
    page("help/updating.md", heading, 1, downloads, **{"<older version>": FIRST, "<your copy>": copy})
    host.check(FIRST, kept=("machine test message one",), gone=("machine test message three",))


def main() -> int:
    shutil.rmtree(LOGS, ignore_errors=True)
    LOGS.mkdir(parents=True)
    try:
        with tempfile.TemporaryDirectory() as work:
            run(Path(work))
    except Failed as failure:
        print(f"\nmachine test: {step}: {failure}", file=sys.stderr)
        (LOGS / "journal.txt").write_text(output("journalctl", "-u", "yourterms-host", "-u", "yourterms-agent-firewall", "-u", "docker", "--no-pager"))
        print(f"machine test: its log, the updates' output and the journal are in {LOGS.relative_to(ROOT)}", file=sys.stderr)
        return 1
    print(f"\nmachine test: passed in {round(time.monotonic() - STARTED)} seconds")
    return 0


if __name__ == "__main__":
    sys.exit(main())
