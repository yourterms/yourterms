#!/usr/bin/env python3
"""The machine test: the agent host's install and update on a real machine with systemd, Docker
and gVisor, run as an owner runs them, with sudo (docs/testing.md#the-machine-test).

  python3 apps/runner/release/machine_test.py

The full tier runs it on a fresh runner (.github/workflows/full.yml). Run it yourself only on a
throwaway machine, because it sets the machine up and installs the host and leaves both: as a user
with sudo, on Ubuntu x64 with systemd, with the tools this repository's build needs (git, just,
pnpm and the pinned Node.js, docs/install.md#tools). It stops before changing anything where a
host is installed already.

The steps are in run(); what they cover is in apps/runner/README.md#tests. Every owner command
they run is taken from the member pages, a ```sh block or an inline command found in the section
the page gives it, with only the page's own placeholders put in, and the steps check what each
command should have done. It stops at the first check that fails, naming the step and what it
expected.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.server
import json
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
LOGS = ROOT / "apps/runner/out/machine-test"
# Release versions no published release has, in the order an owner would get them.
FIRST, SECOND, BROKEN = "2000.1.1", "2000.1.2", "2000.1.3"
# BROKEN's entry point: it shows that it was switched in and started, changes the host's data and
# stops, as a release whose storage step fails does.
BROKEN_MAIN = f"""import {{ writeFileSync }} from "node:fs";
import {{ join }} from "node:path";
writeFileSync(join(process.env.YOURTERMS_RUNNER_HOME ?? "", "machine-test-broken"), "");
console.log(`machine test: {BROKEN} started from ${{import.meta.filename}}`);
throw new Error("machine test: this release stops as it starts");
"""
# The file BROKEN writes into the data, which must be set aside when the update goes back.
BROKEN_MARK = "/var/lib/yourterms/runner/machine-test-broken"
MACHINE = "### What the machine needs first"
# Where the one command is served from, which the test reads from this checkout instead.
COMMAND = "curl -fsSL https://raw.githubusercontent.com/yourterms/yourterms/main/apps/runner/release/bootstrap.sh"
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


def section(page: str, heading: str) -> tuple[list[str], list[str]]:
    """The section `heading` of `page`: its ```sh blocks, as an owner copies them, and its lines
    outside any code block."""
    lines = (ROOT / page).read_text().splitlines()
    expect(heading in lines, f"{page} to have the heading {heading!r}")
    level = heading.split(" ")[0]
    blocks: list[str] = []
    prose: list[str] = []
    block: list[str] | None = None
    fenced = False
    indent = 0
    for line in lines[lines.index(heading) + 1 :]:
        if line.strip().startswith("```"):
            if line.strip() == "```sh":
                block, indent = [], len(line) - len(line.lstrip())
            elif block is not None:
                blocks.append("\n".join(block) + "\n")
                block = None
            fenced = not fenced
        elif block is not None:
            block.append(line[indent:])
        elif not fenced:
            if line.startswith("#") and len(line.split(" ")[0]) <= len(level):
                break
            prose.append(line)
    return blocks, prose


def block(page: str, heading: str, index: int) -> str:
    """The section's `index`th ```sh block."""
    blocks = section(page, heading)[0]
    expect(index < len(blocks), f"{page}, {heading}, to show at least {index + 1} ```sh block(s), not {len(blocks)}")
    return blocks[index]


def inline(page: str, heading: str, start: str) -> str:
    """The one inline command of the section that begins with `start`."""
    found = [span for line in section(page, heading)[1] for span in re.findall(r"`([^`]+)`", line) if span.startswith(start)]
    expect(len(found) == 1, f"{page}, {heading}, to show one command starting {start!r}, not {len(found)}")
    return found[0]


def page(page: str, heading: str, index: int, cwd: Path, **values: str) -> str:
    """Runs the section's `index`th block as written, each `<name>` it shows put in as the page
    says; its output."""
    text = block(page, heading, index)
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


def chat(address: str) -> tuple[list[dict], list[str]]:
    """The host's agents, and the member's messages in its first agent's chat as the app opens it."""
    with contextlib.closing(Client(address)) as client:
        agents = client.call("agent/list")["agents"]
        expect(len(agents) == 1, f"one agent, not {len(agents)}")
        snapshot = client.call("thread/subscribe", {"threadId": agents[0]["chatId"], "afterSeq": None})["snapshot"]
        return agents, [item["text"] for turn in snapshot["turns"] for item in turn["items"] if item["type"] == "userMessage"]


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
        agents, messages = chat(self.address)
        expect(agents[0]["id"] == self.agent, "the agent made before")
        expect(computer() == self.computer, "the agent's computer made before")
        for message in kept:
            expect(message in messages, f"the chat to hold the member's message {message!r}, not only {messages}")
        for message in gone:
            expect(message not in messages, f"the chat not to hold the member's message {message!r}")


def begin(name: str) -> None:
    global step
    step = name
    print(f"\n== {name} ({round(time.monotonic() - STARTED)} s)", flush=True)


def active(unit: str) -> str:
    return output("systemctl", "show", "-p", "ActiveState", "--value", unit)


def machine_commands() -> str:
    """The page's machine step, without docker.io where its check finds Docker's own packages
    installed, as on the full tier's runner."""
    commands = block("help/installing.md", MACHINE, 0)
    check = sh("bash", "-c", inline("help/installing.md", MACHINE, "dpkg-query"), check=False).stdout.strip()
    if check == inline("help/installing.md", MACHINE, "install ok"):
        print("Docker's own packages are installed: the page's commands without docker.io")
        expect(commands.count(" docker.io") == 1, f"help/installing.md, {MACHINE}, to install docker.io once")
        commands = commands.replace(" docker.io", "")
    return commands


def allows_suid(runtime: dict) -> bool:
    """Whether Docker's runtime entry for runsc turns --allow-suid on, its last say on it."""
    suid = [arg for arg in runtime.get("runtimeArgs") or [] if arg.split("=")[0] == "--allow-suid"]
    return suid[-1:] in (["--allow-suid"], ["--allow-suid=true"])


def went_back(result: subprocess.CompletedProcess) -> None:
    """Each stage of an update to BROKEN that went back to SECOND: BROKEN switched in and
    started, failed, and the data it changed was set aside for the backup."""
    for line in (f"update: {BROKEN} did not start; going back to {SECOND} and the data as it was", f"update: the host runs {SECOND} again, on the data as it was"):
        expect(line in result.stdout, f"the update to say {line!r}")
    expect(result.returncode == 1, f"the update to end with status 1, not {result.returncode}")
    started = f"machine test: {BROKEN} started from /opt/yourterms/{BROKEN}/app/apps/runner/src/main.ts"
    expect(started in output("journalctl", "-u", "yourterms-host", "--no-pager"), f"{BROKEN} switched in and started, its journal saying {started!r}")
    expect(not succeeds("test", "-e", BROKEN_MARK), f"the data {BROKEN} changed set aside, so no {BROKEN_MARK}")


def timer_off() -> None:
    timer = "yourterms-host-update.timer"
    expect(output("systemctl", "is-enabled", timer) == "disabled" and active(timer) == "inactive", "the nightly update's timer to be neither enabled nor active")


def timer_on() -> None:
    timer = "yourterms-host-update.timer"
    expect(output("systemctl", "is-enabled", timer) == "enabled" and active(timer) == "active", "the nightly update's timer to be enabled and active")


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
    """SECOND's archive stamped as BROKEN, both version files, with BROKEN_MAIN as its entry point."""
    with tarfile.open(downloads / archive(SECOND)) as source:
        source.extractall(work / "broken", filter="data")
    folder = work / "broken" / f"yourterms-host-{BROKEN}-linux-x64"
    (work / "broken" / f"yourterms-host-{SECOND}-linux-x64").rename(folder)
    (folder / "VERSION").write_text(f"{BROKEN}\n")
    package = folder / "app/apps/runner/package.json"
    package.write_text(json.dumps(json.loads(package.read_text()) | {"version": BROKEN}, indent=2) + "\n")
    (folder / "app/apps/runner/src/main.ts").write_text(BROKEN_MAIN)
    with tarfile.open(work / archive(BROKEN), "w:gz") as target:
        target.add(folder, arcname=folder.name, filter=as_root)
    return work / archive(BROKEN)


def publish(work: Path, version: str, release: Path) -> Path:
    """The folder of `release` published as `version`, as GitHub serves it: the archive and its
    list, signed by the test's key as the Latest key."""
    folder = work / f"release-{version}"
    folder.mkdir()
    shutil.copy(release, folder / archive(version))
    digest = hashlib.sha256((folder / archive(version)).read_bytes()).hexdigest()
    (folder / "SHA256SUMS").write_text(f"{digest}  {archive(version)}\n")
    sh("ssh-keygen", "-q", "-Y", "sign", "-f", work / "key", "-n", "yourterms-latest", folder / "SHA256SUMS")
    return folder


def updater(work: Path, version: str) -> list[str]:
    """The installed updater offered the published `version` and checking it with the test's key
    (machine-update.ts), in place of `yourterms-host-update --yes`."""
    return ["/opt/yourterms/current/node/bin/node", str(HERE / "machine-update.ts"), version, str(work / f"release-{version}"), str(work / "key.pub")]


def update(work: Path, version: str, release: Path) -> subprocess.CompletedProcess:
    """The installed updater taking `release`, published as `version`; its output is kept as
    update-<version>.txt."""
    publish(work, version, release)
    result = sudo(*updater(work, version), check=False)
    (LOGS / f"update-{version}.txt").write_text(result.stdout + result.stderr)
    return result


class GitHub(http.server.ThreadingHTTPServer):
    """GitHub's two addresses the one command asks, offering the release `offered` on Latest from
    its published folder; nothing is on Stable."""

    def __init__(self, work: Path):
        self.offered = ""
        github = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                tag = f"v{github.offered}"
                file = work / f"release-{github.offered}" / self.path.rsplit("/", 1)[-1]
                if self.path == "/api?per_page=1":
                    body = json.dumps([{"tag_name": tag, "body": "", "prerelease": True}]).encode()
                elif self.path.startswith(f"/download/{tag}/") and file.is_file():
                    body = file.read_bytes()
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        super().__init__(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()


def one_command(work: Path, github: GitHub, update: list[str] | None = None) -> subprocess.CompletedProcess:
    """help/installing.md's one command on Latest as the page writes it, the script read from this
    checkout instead of GitHub, asking `github` instead and trusting the test's key alone; where it
    hands over to the updater, `update` runs instead, and without one the handover fails."""
    wrapper = work / "updater"
    wrapper.write_text("#!/bin/sh\n" + (f"exec {' '.join(update)}\n" if update else "echo 'machine test: no update expected' >&2; exit 1\n"))
    wrapper.chmod(0o755)
    base = f"http://127.0.0.1:{github.server_address[1]}"
    text = (HERE / "bootstrap.sh").read_text()
    # The values main() starts with, as test_bootstrap.py replaces them.
    for name, value in (("api", f"{base}/api"), ("downloads", f"{base}/download"), ("updater", wrapper)):
        text = re.sub(rf"^\t{name}=.*$", f"\t{name}={value}", text, flags=re.M)
    signer = f'yourterms-latest namespaces="yourterms-latest" {(work / "key.pub").read_text()}'
    text = re.sub(r"(?m)(^signers\(\) \{\n\tcat <<'EOF'\n)(?:.*\n)*?(EOF\n)", lambda found: found[1] + signer + found[2], text)
    expect("api.github.com" not in text and "/usr/local/sbin" not in text, "the test's copy of bootstrap.sh to ask the test's server and run the test's updater")
    (work / "bootstrap.sh").write_text(text)
    command = [found for found in section("help/installing.md", "### Install it")[0] if COMMAND in found and "YOURTERMS_CHANNEL=latest" in found]
    expect(len(command) == 1, f"help/installing.md, Install it, to show {COMMAND} on Latest once")
    return sh("bash", "-ec", command[0].replace(COMMAND, f"cat {work / 'bootstrap.sh'}"), cwd=work, check=False)

def run(work: Path) -> None:
    downloads = work / "downloads"
    downloads.mkdir()

    begin("prepare the machine as help/installing.md says")
    expect(not Path("/opt/yourterms").exists() and not Path("/var/lib/yourterms").exists(), "no host installed on this machine, since the test installs its own")
    sh("bash", "-ec", machine_commands())
    runtime = json.loads(sh("bash", "-ec", inline("help/installing.md", MACHINE, "sudo docker info")).stdout) or {}
    expect(allows_suid(runtime), f"Docker's runtime runsc with --allow-suid on, not {runtime}")

    begin(f"build {FIRST} and {SECOND} as release.yml does")
    build(work, downloads)
    sh("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", work / "key")
    github = GitHub(work)
    publish(work, FIRST, downloads / archive(FIRST))
    github.offered = FIRST

    begin(f"install {FIRST} with the one command of help/installing.md")
    result = one_command(work, github)
    expect(result.returncode == 0, f"the one command to end with status 0, not {result.returncode}")
    printed = result.stdout
    expect(f"The list of v{FIRST}'s files carries a good latest signature." in printed, "the command to say the release's list is signed")
    expect(f"The YourTerms agent host {FIRST} runs as yourterms-host.service" in printed, "the installer to say the host runs")
    found = re.search(r"\((127\.0\.0\.1:\d+)\)|agent host's address: (\S+)", printed)
    expect(found is not None, "the installer to print the host's address")
    host = Host(next(group for group in found.groups() if group))
    host.check(FIRST)
    expect(output("systemctl", "is-enabled", "yourterms-host") == "enabled", "yourterms-host.service to start with the machine")
    expect(output("cat", "/etc/yourterms/channel") == "latest", "/etc/yourterms/channel to say latest, the channel the command named")
    # Nightly updates stay the owner's choice: off, with the line that turns them on printed.
    timer_off()
    turn_on = [line.strip() for line in printed.splitlines() if line.strip().startswith("sudo systemctl enable")]
    expect(len(turn_on) == 1, "the command to print one line that turns nightly updates on")
    sh("bash", "-ec", turn_on[0])
    timer_on()
    # Off with the page's command, so the real updater, which asks GitHub, never runs during the test.
    sh("bash", "-ec", inline("help/updating.md", "### With the update command", "sudo systemctl disable"))
    timer_off()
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

    begin(f"install {FIRST} again over itself, as help/installing.md says")
    again = sh("bash", "-ec", inline("help/installing.md", "### Install it", "sudo /opt/yourterms/current/")).stdout
    expect(f"({host.address})" in again or f"address: {host.address}" in again, f"the installer to print the same address, {host.address}")
    host.check(FIRST, kept=("machine test message one",))
    expect(status(host.address)["modelReady"], "the owner's setting kept")
    timer_off()

    begin(f"update {FIRST} to {SECOND} on Latest by running the one command again")
    sh("bash", "-ec", inline("help/updating.md", "### With the update command", "echo latest"))
    expect(output("cat", "/etc/yourterms/channel") == "latest", "/etc/yourterms/channel to say latest")
    publish(work, SECOND, downloads / archive(SECOND))
    github.offered = SECOND
    result = one_command(work, github, update=updater(work, SECOND))
    (LOGS / f"update-{SECOND}.txt").write_text(result.stdout + result.stderr)
    expect(f"The agent host {FIRST} is installed here." in result.stdout, "the command to say which host it found and that its updater takes over")
    expect(result.returncode == 0 and f"update: the host runs {SECOND}" in result.stdout, f"the update to end with `update: the host runs {SECOND}` and status 0, not {result.returncode}")
    host.check(SECOND, kept=("machine test message one",))
    expect(output("ls", "/opt/yourterms").split() == sorted(["current", FIRST, SECOND]), f"/opt/yourterms to keep {FIRST} and {SECOND}")
    expect(succeeds("test", "-f", f"/var/lib/yourterms-backups/{FIRST}/runner/runner.db"), f"the backup of {FIRST}'s data")

    begin(f"go back to {FIRST} as help/updating.md says after the update command")
    send(host.address, "machine test message two")
    host.check(SECOND, kept=("machine test message one", "machine test message two"))
    heading = "### Going back after the update command"
    # An update running meanwhile, which the page's first block must wait for: the update's own
    # service, with a stand-in command that takes a few seconds.
    standin = "/etc/systemd/system/yourterms-host-update.service.d/machine-test.conf"
    sudo("mkdir", "-p", str(Path(standin).parent))
    sudo("tee", standin, input="[Service]\nExecStart=\nExecStart=/bin/sleep 3\n")
    sudo("systemctl", "daemon-reload")
    # Nightly updates on, as an owner who uses them has them, which the page's block turns off.
    sh("bash", "-ec", inline("help/updating.md", "### With the update command", "sudo systemctl enable"))
    timer = "yourterms-host-update.timer"
    expect(output("systemctl", "is-enabled", timer) == "enabled" and active(timer) == "active", "the page's command to turn nightly updates on")
    sudo("systemctl", "start", "--no-block", "yourterms-host-update.service")
    deadline = time.monotonic() + 10
    while active("yourterms-host-update.service") != "activating":
        expect(time.monotonic() < deadline, "the stand-in update to run within 10 seconds")
        time.sleep(0.2)
    page("help/updating.md", heading, 0, downloads)
    expect(active("yourterms-host-update.service") != "activating", "the page's first block to wait until the running update ended")
    timer_off()
    sudo("rm", standin)
    sudo("systemctl", "daemon-reload")
    # The page's one placeholder here, the example version after `v=`, is what its listing shows.
    had = sh("bash", "-ec", inline("help/updating.md", heading, "sudo ls")).stdout.strip()
    expect(had == FIRST, f"the page's listing of the backups to show {FIRST}, not {had!r}")
    text, put = re.subn(r"^v=[0-9]{4}\.[0-9]+\.[0-9]+", f"v={had}", block("help/updating.md", heading, 1), flags=re.M)
    expect(put == 1, f"help/updating.md, {heading}, to set v= to an example version once")
    result = sh("bash", "-ec", text, cwd=downloads)
    expect("runs as yourterms-host.service" in result.stdout, "the older release's installer to end with `runs as yourterms-host.service`")
    host.check(FIRST, kept=("machine test message one",), gone=("machine test message two",))
    expect(succeeds("test", "-d", "/var/lib/yourterms.after-update"), "the data from after the update set aside in /var/lib/yourterms.after-update")
    sh("bash", "-ec", inline("help/updating.md", heading, "sudo rm -rf"))
    expect(not succeeds("test", "-e", "/var/lib/yourterms.after-update"), "the page's command to delete /var/lib/yourterms.after-update")

    begin(f"install {SECOND} over {FIRST} by hand, as help/updating.md says")
    copy = page("help/updating.md", "### By hand", 0, downloads).strip().splitlines()[-1]
    expect(succeeds("test", "-f", f"{copy}/runner/runner.db"), "the by-hand copy of the data")
    page("help/installing.md", "#### By hand", 0, downloads, **{"<version>": SECOND})
    host.check(SECOND, kept=("machine test message one",))
    send(host.address, "machine test message three")
    host.check(SECOND, kept=("machine test message one", "machine test message three"))

    begin(f"update {SECOND} to {BROKEN}, which stops as it starts, and go back")
    went_back(update(work, BROKEN, broken(work, downloads)))
    host.check(SECOND, kept=("machine test message one", "machine test message three"))
    expect(output("ls", "/opt/yourterms").split() == sorted(["current", SECOND]), f"/opt/yourterms to keep {SECOND} alone")
    expect(not succeeds("test", "-e", "/var/lib/yourterms.failed"), "/var/lib/yourterms.failed deleted once the host ran again")

    begin(f"go back to {FIRST} by hand, as help/updating.md says for an older release")
    heading = "### Going back to an older release"
    # The one command unpacked it in a folder it deleted, so it is unpacked again, as the page says.
    sh("tar", "xzf", archive(FIRST), cwd=downloads)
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
    except Exception as error:
        if not isinstance(error, Failed):
            traceback.print_exc()
        print(f"\nmachine test: {step}: {error if isinstance(error, Failed) else f'{type(error).__name__}: {error}'}", file=sys.stderr)
        (LOGS / "journal.txt").write_text(output("journalctl", "-u", "yourterms-host", "-u", "yourterms-agent-firewall", "-u", "docker", "--no-pager"))
        print(f"machine test: its log, the updates' output and the journal are in {LOGS.relative_to(ROOT)}", file=sys.stderr)
        return 1
    print(f"\nmachine test: passed in {round(time.monotonic() - STARTED)} seconds")
    return 0


if __name__ == "__main__":
    sys.exit(main())
